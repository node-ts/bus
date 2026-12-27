---
name: add-transport
description: Scaffold a new @node-ts/bus transport adapter package (e.g. Kafka, Azure Service Bus, Redis) that implements the bus-core Transport interface and passes the shared bus-test suite. Use when asked to add or create a new transport/message broker adapter in this repo.
---

# Add a transport package

Use `packages/bus-rabbitmq` (a push-based broker) or `packages/bus-sqs` (a polled queue) as the template, whichever is closer. Read `packages/bus-core/src/transport/transport.ts` and the chosen package's `CLAUDE.md` before writing code. Follow the Conventions section of the root `CLAUDE.md`.

## 1. Package skeleton — `packages/bus-<name>/`

- `package.json`, copied from bus-rabbitmq and changed:
  - `name` `@node-ts/bus-<name>`, `version` `1.0.0`, plus `description`, `license: MIT`, and `repository` with `directory: packages/bus-<name>`.
  - Keep `type`, `main`, `types`, `exports` and `files` as they are: `exports` points `import` at `dist/index.mjs` and `require` at `dist/index.js`. Keep `publishConfig.access: public`.
  - scripts: `clean`, `build: tsc`, `build:watch`.
  - `dependencies`: the client SDK, `@node-ts/bus-messages: workspace:^`, `tslib`.
  - `devDependencies`: `@node-ts/bus-core: workspace:^`, `@node-ts/bus-test: workspace:^`, `typemoq`, `typescript`.
  - `peerDependencies`: `"@node-ts/bus-core": "^2.0.0"`.
- `tsconfig.json`, copied from bus-rabbitmq: extends `../../tsconfig.json` and excludes `*.spec.ts`, `*.integration.ts` and `test` from the build.
- `src/index.mts`, copied as is. It is the ESM entry and re-exports the CJS build, so `import` and `require` share one module instance. The copied `tsconfig.json` already includes it. After `pnpm build`, run `pnpm check:packages` to lint the packed package.
- `pnpm-workspace.yaml` already includes `packages/**`. Run `pnpm i`.

## 2. Configuration — `src/<name>-transport-configuration.ts`

An interface that extends `TransportConfiguration` from bus-core (`queueName`, `deadLetterQueueName?`), or `Omit<>`s parts of it the way bus-sqs does. Give every field JSDoc, and document defaults with `@default`. Declare the defaults as UPPER_SNAKE constants in the transport file.

## 3. Transport — `src/<name>-transport.ts`

`export class <Name>Transport implements Transport<RawMessage>`. The constructor takes the configuration, plus an optional client so tests can inject one.

The bus calls methods in this order: `prepare` → `connect` → `initialize` → `start` → … → `stop` → `disconnect` → `dispose`. `provision` runs after `connect` at deploy time (`bus provision`), or before `initialize` with `withAutoProvision()`; see `docs/guide/provisioning.md`.

- `endpointName` (required, readonly): the service queue's name.
- `prepare(coreDependencies)`: store the dependencies and create the logger with `coreDependencies.loggerFactory('@node-ts/bus-<name>:<name>-transport')`.
- `connect?({ concurrency })` / `disconnect?()`: open and close connections. Use `concurrency` as the prefetch limit if the broker supports one.
- `provision?({ handlerRegistry, sendOnly, messageNames, dryRun })`: returns a `ProvisioningPlan` (`adapter`, `resources` of `{ type, name, properties? }` with kebab `<broker>-<kind>` types, and `runtimePermissions` in the broker's native form). Unless `dryRun`, create a topic for each of `messageNames`, and unless `sendOnly`, the service queue, the dead-letter queue, and subscriptions of the service queue to `handlerRegistry.getMessageNames()` plus `handlerRegistry.getExternallyManagedTopicIdentifiers()` (the `topicIdentifier`s from `withCustomHandler`). It must be idempotent.
- `initialize?({ handlerRegistry, sendOnly, messageNames, verifyResources, autoProvision })`: create nothing. When `verifyResources` is set, check with read-only calls that everything `provision()` creates exists, and throw `ResourcesNotProvisioned('<Name>Transport', missing)` naming each missing resource. Only when `autoProvision` is set may `publish`/`send` create a topic they find missing.
- `publish(event, attrs?, sendOptions?)` / `send(command, attrs?, sendOptions?)`: serialize with `coreDependencies.messageSerializer.serialize`, and carry `correlationId`, `messageId`, `sentAt`, `attributes` and `stickyAttributes` through the broker's headers or attributes. They must survive `returnMessage` and the dead-letter queue. Use the broker's native id as `TransportMessage.id` when it has one (SQS `MessageId`). A broker with no native id uses the bus `messageId` (RabbitMQ's AMQP `messageId` property). Write `sendOptions.headers` (set by outgoing middleware) as native headers, and throw `TransportHeaderReserved` for a name the transport writes itself, both there and in `assertSendable?(outgoing)`, which the bus calls with the whole message, attributes and headers before buffering, storing or sending it. There, also throw `MessageNotSendable` for what the broker refuses however often it's sent, such as an attribute's name or size: build the headers in one function that `assertSendable` and the sends share (`bus-rabbitmq`'s `toPublishOptions` and `src/assert-sendable.ts`), name the attribute but never its value, and refuse nothing the broker might accept. Map the broker's own permanent refusals to it too, since the dispatcher never pauses for a `MessageNotSendable`.
- `send`, `publish` and `sendToAddress` resolve only once the broker has the message. `sendOptions.timeoutMs` is set only for a message the bus has stored and will send again: a transport that holds messages back, such as while it reconnects, must reject within it and never send the message afterwards. Without it, wait for as long as it takes, and after `stop()` don't reject a send that could still be sent.
- `readNextMessage()`: return `{ id, domainMessage, raw, attributes }` (a `TransportMessage`), or `undefined` when there's nothing to read. It must not block forever, and `stop()` must release any reads still waiting.
- `deleteMessage(msg)`: ack the message.
- Unhandled messages: deliver a message the service has no handler for like any other, and never delete or filter it in the transport. The bus fails it with `HandlerNotRegistered`, so it's returned with a delay and then dead-lettered, which lets an instance that has the handler take it during a rolling deployment. `transportTests` checks this. Only a transport no other instance can read from, like `InMemoryQueue`, may drop them before queuing.
- `readNextMessage()` sets `TransportMessage.failedAttempts`: how many times handling the message failed before this delivery, `0` the first time (a delivery count minus one, or a header `returnMessage` writes).
- `returnMessage(msg, delay)`: make it visible again after `delay` milliseconds (from the bus' recoverability policy), with one more failed attempt. Never dead-letter here: the bus decides when a message is out of attempts and calls `fail` instead.
- `fail(msg, failure)`: copy it to the dead-letter queue with its attributes and headers, plus a `bus-failure` header (`FAILURE_HEADER`) holding `toFailureHeader(failure)`, then remove it from the service queue (ack/delete). The bus calls exactly one of `deleteMessage`, `returnMessage` or `fail` per message. Reserve `bus-failure` in `assertSendable`.
- `start?()`, `stop?()`, `dispose?()` as needed.

Put errors in `src/error/`, following the root error convention.

## 4. Exports — `src/index.ts`

Export the configuration and the transport, plus any attribute helpers other packages need.

## 5. Tests

- `src/<name>-transport.integration.ts`: `describe('<Name>Transport', () => { … transportTests(transport, publishSystemMessage, systemMessageTopicIdentifier, readAllFromDeadLetterQueue, { accepted, refused }) })`, importing `transportTests` and `TestSystemMessage` from `@node-ts/bus-test`. The last argument is optional: sticky attributes just within and just over each of the broker's limits, with `replies: { accepted, refused }` if replies have others.
  - `publishSystemMessage(value)` publishes a raw `TestSystemMessage` with the attribute `systemMessage = value` onto `systemMessageTopicIdentifier`.
  - `readAllFromDeadLetterQueue()` waits for a message to arrive, then reads, deletes and returns `DeadLetteredMessage[]` (`{ message, attributes, failure }`, with `failure` from `fromFailureHeader()`).
  - The suite provisions its bus with `bus.provision()` and then initializes it without provisioning. Create anything else, such as the system message topic, in `beforeAll`, and purge or delete what's created in `afterAll`. Put any env vars in the root `test.env`.
  - Every other test bus uses `.withAutoProvision()`. Test that `initialize()` without provisioning throws `ResourcesNotProvisioned` naming what's missing, and that a dry run creates nothing.
  - The shared suites pass bus-test's own generated message types to their buses. Every other bus the test builds that receives messages needs `.withMessageTypes(messageTypes)` with its fixtures' types: add `generate:message-types`/`check:message-types` scripts and a `@node-ts/bus-cli` devDependency, and export the generated file from the fixtures' `index.ts` (see bus-rabbitmq's `src/test`). Give each bus its own transport instance, since `build()` throws `TransportAlreadyInUse` for one another bus uses.
  - bus-test is imported from its build (`dist`), like bus-core, so run `pnpm build` after changing it. `packages/bus-test/README.md` documents the suite's parameters for third-party transport authors.
- `src/<name>-transport.spec.ts`: unit tests using a typemoq mock of the client, following the test conventions in the root `CLAUDE.md`.

## 6. Docs and wiring

- A docs page, `docs/transports/<name>.md`, laid out like `docs/transports/rabbitmq.md`, with its snippet in `docs/snippets/<name>.ts`, a sidebar entry in `docs/.vitepress/config.mts` and a card in `docs/transports.md`.
- `README.md`, following the Package READMEs template in `docs/README.md` (like bus-rabbitmq's): install line with the `@node-ts/bus-core` peer, a Usage block synced from the docs snippet with a `<!-- <<< @/snippets/<name>.ts -->` marker (`pnpm docs:sync-readmes`), a Configuration table matching the configuration interface's `@default`s, and Learn more links to the docs page. No Development section: local infra goes in `docker-compose.yml`.
- Add a bullet to `## Components` in the root `README.md`.
- Add `packages/bus-<name>/CLAUDE.md` (design, config defaults, retry semantics, local infra), and add the infra line to the root `CLAUDE.md` Commands section.

## 7. Verify

```sh
pnpm build   # other packages import bus-core from dist
pnpm exec dotenv -e test.env -- jest packages/bus-<name>
pnpm format:check
pnpm docs:typecheck && pnpm docs:build && pnpm docs:check-readmes
```

The shared suite needs the real broker running locally. If it isn't available, tell the user rather than skipping the integration test.
