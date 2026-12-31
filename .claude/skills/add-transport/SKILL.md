---
name: add-transport
description: Scaffold a new @node-ts/bus transport adapter package (e.g. Kafka, Azure Service Bus, Redis) that implements the bus-core Transport interface and passes the shared bus-test suite. Use when asked to add or create a new transport/message broker adapter in this repo.
---

# Add a transport package

Start from the skeleton in `docs/snippets/transports/my-transport.ts`, which has every method a transport needs and nothing else, and its integration test next to it. Then read:

- `packages/bus-core/src/transport/transport.ts`, the contract. Its JSDoc is the specification; this skill only adds what's specific to this repo.
- `packages/bus-core/CLAUDE.md`, for how the bus uses a transport: provisioning, settling, sending and stored messages.
- `packages/bus-postgres/src/postgres-transport.ts`, the simplest complete transport here, for how waiting reads, `stop()` and retries fit together. Take the package files from `packages/bus-redis`, since bus-postgres is a persistence too.
- `packages/bus-sqs/src/sqs-subscription-pruner.ts` only if the broker has subscriptions to prune. Don't start from bus-rabbitmq or bus-azure-service-bus: most of their code recovers push consumers and connections.

Follow the Conventions section of the root `CLAUDE.md`.

## 1. Package skeleton — `packages/bus-<name>/`

- `package.json`, copied from bus-redis and changed:
  - `name` `@node-ts/bus-<name>`, `version` `0.0.0` (the first release's changeset raises it), plus `description`, `license: MIT`, and `repository` with `directory: packages/bus-<name>`.
  - Keep `type`, `main`, `types`, `exports` and `files` as they are: `exports` points `import` at `dist/index.mjs` and `require` at `dist/index.js`. Keep `publishConfig.access: public`.
  - scripts: `clean`, `build: tsc`, `build:watch`.
  - `dependencies`: `@node-ts/bus-messages: workspace:^`, `tslib`, and the client SDK, unless users pass a client of their own, as in bus-redis, where it's a peer and dev dependency.
  - `devDependencies`: `@node-ts/bus-core: workspace:^`, `@node-ts/bus-test: workspace:^`, `typemoq`, `typescript`.
  - `peerDependencies`: `@node-ts/bus-core`, with the range the other adapters have.
- `tsconfig.json`, copied from bus-redis: extends `../../tsconfig.json` and excludes `*.spec.ts`, `*.integration.ts` and `test` from the build. The root `tsconfig.eslint.json` and Jest config pick the package up on their own.
- `src/index.mts`, copied as is. It is the ESM entry and re-exports the CJS build, so `import` and `require` share one module instance. The copied `tsconfig.json` already includes it. After `pnpm build`, run `pnpm check:packages` to lint the packed package.
- `pnpm-workspace.yaml` already includes `packages/**`. Run `pnpm i`.

## 2. Configuration — `src/<name>-transport-configuration.ts`

An interface that extends `TransportConfiguration` from bus-core (`queueName`, `deadLetterQueueName?`), or `Omit<>`s parts of it the way bus-sqs does. Give every field JSDoc, and document defaults with `@default`. Declare the defaults as UPPER_SNAKE constants in the transport file.

## 3. Transport — `src/<name>-transport.ts`

`export class <Name>Transport implements Transport<RawMessage>`. The constructor takes the configuration, plus an optional client so tests can inject one.

The bus calls `prepare` → `connect` → `initialize` → `start` → … → `stop` → `dispose`. `provision` runs after `connect` at deploy time (`bus provision`), or before `initialize` with `withAutoProvision()`; `prune` runs after `connect` (`bus prune`). See `docs/guide/provisioning.md` and `docs/guide/pruning.md`. A dry run of `provision` comes without `connect`, and `dispose` may come without either.

Required:

- `endpointName` (readonly): the service queue's name.
- `prepare(coreDependencies)`: keep the `messageSerializer`, and create the logger with `coreDependencies.loggerFactory('@node-ts/bus-<name>:<name>-transport')`.
- `publish(event, attributes?, sendOptions?)` / `send(command, attributes?, sendOptions?)`: write the body with `messageSerializer.serialize`, and `correlationId`, `messageId`, `sentAt`, `replyTo`, `attributes` and `stickyAttributes` as the broker's headers or attributes. Write `sendOptions.headers` (set by outgoing middleware) as native headers. Build them all in one function that the sends and `assertSendable` share.
  - Resolve only once the broker has the message.
  - `sendOptions.timeoutMs` is set only for a message the bus has stored and will send again: a transport that holds messages back, such as while it reconnects, must reject within it and never send the message afterwards. Without it, wait for as long as it takes, and after `stop()` don't reject a send that could still be sent.
- `sendToAddress(address, message, attributes?, sendOptions?)`: `ctx.reply()`. Send straight to one queue, bypassing topics, written as `send` does. Throw `EndpointNotFound` when the broker says there's no such queue.
- `assertSendable({ message, attributes, headers, destination })`: called before a message is buffered, stored or sent. It's synchronous and doesn't call the broker. Throw `TransportHeaderReserved` for a header the transport writes itself, `bus-failure` included, and `MessageNotSendable` for what the broker refuses however often it's sent, naming the attribute but never its value. Refuse nothing the broker might accept. Make the same checks in the sends, and map the broker's own permanent refusals to `MessageNotSendable` too, since the dispatcher never pauses for one.
- `readNextMessage()`: return a new `TransportMessage` for each delivery, or `undefined` when there's nothing to read. It must not block forever, and `stop()` must release reads that are waiting.
  - `id` is the broker's own id when it has one (SQS `MessageId`), or else the bus `messageId` (RabbitMQ).
  - `failedAttempts` is how many times handling it failed before this delivery, `0` the first time: a header `returnMessage` writes, or a delivery count minus one if the broker can't tell failures from deliveries that never finished.
  - `abandonedDeliveries` is how many deliveries in a row, before this one, ended without being settled (the process stopped, or the lease ran out). Only set it if the broker can tell. `failedAttempts` must then leave them out, and `returnMessage` set it to 0. Otherwise the broker needs a limit of its own, like SQS's `maxReceiveCount`.
  - Dead-letter a message whose body can't be parsed, with `createMessageFailure`, or it's delivered forever. Give that failure and the promise of the move to the `reportUnreadableMessage?.()` of `initialize`'s options before awaiting it, and pass the suite `reportsUnreadableMessages: true`.
  - Deliver a message the service has no handler for like any other. The bus fails it with `HandlerNotRegistered`, so it's returned and then dead-lettered, and an instance that has the handler can take it during a rolling deployment. Only a transport no other instance can read from may drop it, by asking `isHandled(message)` from `initialize`'s options, as `InMemoryQueue` does.
- The bus calls exactly one of these for each message it was given. They're also called after `stop()`, until `dispose()`:
  - `deleteMessage(message)`: ack it.
  - `returnMessage(message, delay)`: make it visible again after `delay` milliseconds, with one more failed attempt and everything else as it was. Never dead-letter here: the bus decides when a message is out of attempts. If the broker would refuse the retry however often it's tried, such as a copy with too many headers, leave the message as it is and throw `MessageNotSendable`, and the bus calls `fail` with the handler's error.
  - `fail(message, failure)`: copy it to the dead-letter queue with its attributes and headers, plus a `bus-failure` header (`FAILURE_HEADER`) holding `toFailureHeader(failure)`, then remove it from the service queue. It must take every message, including one `returnMessage` refused, so if the copy would be too large, shorten the failure, then drop headers a replay doesn't need (`packages/bus-rabbitmq/src/copy-headers.ts`).

Optional in the interface, but every transport in this repo needs them:

- `setAside(message, delay)`: with `abandonedDeliveries`. The bus calls it instead of the three above. Put the message back for `delay` milliseconds with both counts unchanged.
- `leaseMs` and `renewLease(message)`: if the broker only hides a message for a while. Hold it for `leaseMs` from now, without changing either count. Return `false` only if this receiver certainly doesn't hold it any more, and throw if that isn't known. The bus settles without waiting for it, so one that arrives late must change nothing: check a receipt, or have `returnMessage` wait for it. `returnMessage` and `fail` leave a message whose lease has ended as it is, since another receiver may have it: `fail` throws, and the next delivery decides.
- `connectionHealth()`: what `bus.health()` goes by. Say what the client already knows (events, pending reads), and never ask the broker, wait or throw. `down` with a `since` from when the connection is lost or a read is overdue until the broker _answers_, and from `start()` until the first answer or accepted consumer. `failed` only once the transport has given up for good, since that restarts the process. `reason` is a fixed text of your own, never an error's, and `code` its code. Import only the type `ConnectionHealth`, so that the adapter runs with an older bus-core.
- `provision({ handledMessageNames, topicIdentifiers, messageNames, sendOnly, sendsAnyMessage, dryRun })`: return a `ProvisioningPlan` (`adapter`, `resources` of `{ type, name, properties? }` with kebab `<broker>-<kind>` types, and `runtimePermissions` in the broker's native form, allowing sends of any message when `sendsAnyMessage`). Unless `dryRun`, create a topic for each of `messageNames` if the broker has them, and unless `sendOnly`, the service queue, the dead-letter queue, and subscriptions of the service queue to `handledMessageNames` and `topicIdentifiers`. The last are topics of `withCustomHandler()` that others manage, so don't create them. It must be idempotent.
- `initialize({ handledMessageNames, topicIdentifiers, isHandled, sendOnly, verifyResources, autoProvision })`: create nothing. When `verifyResources` is set, check with read-only calls that what the bus receives through exists, and throw `ResourcesNotProvisioned('<Name>Transport', missing)` naming each missing resource. Only when `autoProvision` is set may a later `publish` or `send` create a topic it finds missing.
- `deadLetters` with `read(options)`, `replay(deadLetter)` and `remove(deadLetter)`: `bus failed --source dead-letters`. Yield every dead letter that's there at the start, those of other services too, with what the broker knows of where each came from: bus-core alone decides whose it is. End while more keep arriving. Put back in a `finally` what looking took, and call `onIncomplete` if some may be hidden. Replay to the transport's own queue, never to an address from the message, and remove the dead letter only once the broker has the copy. Find out first whether looking can delete, move or hide messages on the broker, and refuse a queue where it could lose one. Start from `packages/bus-postgres/src/postgres-dead-letters.ts`, or `sqs-dead-letter-reader.ts` if reading takes messages.
- `dispose({ signal })`: close everything the transport opened. It must work when nothing was opened, and do nothing the second time. Once `signal` is aborted, which can be while other calls are in progress, destroy every connection so that they reject (`closeOrDestroy()` from bus-core).

Only when the broker needs them:

- `connect({ concurrency })`: open connections. If it rejects, leave none open, since the bus calls it again. Use `concurrency` as the prefetch limit if the broker has one.
- `start()` / `stop()`: begin and end consuming. After `stop()`, give back what was read but not handed to the bus.
- `hasMessageTopics = true`: only when each message goes through a topic or exchange of its own. `provision()` then warns when the bus doesn't know what it sends. A send to a topic that's missing throws `ResourcesNotProvisioned('<Name>Transport', missing, message.$name, { cause })`.
- `findMissingMessageTopics(messageNames)`: with `hasMessageTopics`. Return a description of each topic that doesn't exist, from read-only calls, and throw an error of its own when the service isn't allowed to check one (`SqsTopicCheckRefused`), for `withResourceVerification({ sentMessages: true })`. Give `provision()`'s permissions what it needs when `verifyMessageTopics` is set.
- `returnAddress`: only when a queue's name isn't enough for another service to reply to it, as with SQS queue URLs.
- `resolveReturnAddress(address)`: only when an address could reach something other than a queue. The sender chose it, so throw `ReturnAddressInvalid` for any other kind, without the address in the error, and check again in `sendToAddress`.
- `prune({ handledMessageNames, topicIdentifiers, messageNames, apply, only, keep, allowMissing })`: only when the queue's subscriptions outlive a removed handler. Without it `bus.prune()` finds nothing. List the service queue's own subscriptions, and with `apply`, remove those to messages it no longer handles; never delete a topic or queue. Follow the JSDoc of `Transport.prune` and `TransportPruneOptions` closely, since a mistake here stops a service receiving.

Put errors in `src/error/`, following the root error convention.

## 4. Exports — `src/index.ts`

Export the configuration and the transport, plus any attribute helpers other packages need.

## 5. Tests

- `src/<name>-transport.integration.ts`, starting from `docs/snippets/transports/my-transport.integration.ts`: `describe('<Name>Transport', () => { … transportTests(transport, publishSystemMessage, systemMessageTopicIdentifier, readAllFromDeadLetterQueue, { accepted, refused }, options) })`, importing `transportTests` and `TestSystemMessage` from `@node-ts/bus-test`. The limits are optional: sticky attributes just within and just over each of the broker's limits, with `replies: { accepted, refused }` if replies have others. So is `options`: `{ checksSubscriptions: false }` only if the broker can't list a queue's subscriptions.
  - `publishSystemMessage(value)` publishes a raw `TestSystemMessage` with the attribute `systemMessage = value` onto `systemMessageTopicIdentifier`.
  - `readAllFromDeadLetterQueue()` waits for a message to arrive, then reads, deletes and returns `DeadLetteredMessage[]` (`{ message, attributes, failure }`, with `failure` from `fromFailureHeader()`).
  - The suite provisions its bus with `bus.provision()` and then initializes it without provisioning. Create anything else, such as the system message topic, in `beforeAll`, and purge or delete what's created in `afterAll`. Put any env vars in the root `test.env`.
  - Every other test bus uses `.withAutoProvision()`. Test that `initialize()` without provisioning throws `ResourcesNotProvisioned` naming what's missing, and that a dry run creates nothing. The shared suite only checks topics and subscriptions, so test that too.
  - The shared suites pass bus-test's own generated message types to their buses. Every other bus the test builds that receives messages with Dates or classes needs `.withMessageTypes(messageTypes)` before its handlers: bus-test's exported `messageTypes` with its fixtures, such as `TestCommand`, or for fixtures of your own, add `generate:message-types`/`check:message-types` scripts and a `@node-ts/bus-cli` devDependency, and export the generated file from the fixtures' `index.ts` (see bus-rabbitmq's `src/test` and `package.json`). Give each bus its own transport instance, since `build()` throws `TransportAlreadyInUse` for one another bus uses.
  - bus-test is imported from its build (`dist`), like bus-core, so run `pnpm build` after changing it. `packages/bus-test/README.md` documents the suite's parameters for third-party transport authors.
- `src/<name>-transport-connection.integration.ts`, like bus-postgres's: `transportConnectionTests({ host, port }, address => new <Name>Transport(…))` takes the broker away and freezes it behind a proxy, and checks that the transport connects again, that `connectionHealth()` reports the outage and its end, and that `dispose()` closes every connection. Pass `confidential`, with the user, password and queue in its connection string, to check that `bus.health()` never holds them, and `noticesFrozenBroker: true` unless the client takes over a minute to notice. The suite leaves out the health tests of a transport without `connectionHealth()`, so also test that it's `unknown` before it connects.
- With `hasMessageTopics`: `messageTopicTests` in `src/<name>-transport-message-topics.integration.ts`, like bus-rabbitmq's.
- With `abandonedDeliveries`: `countsAbandonedDeliveries` in `transportConnectionTests`, and `transportCrashTests` in `src/<name>-transport-crash.integration.ts`, with a `crashing-service.mts` script, like bus-redis's.
- `src/<name>-dead-letters.integration.ts`: `deadLetterTests` with an `interrupted-replay.mts` script, like bus-redis's.
- With `renewLease`: `transportLeaseTests` in `src/<name>-transport-lease.integration.ts`, with the same script, like bus-redis's.
- `src/<name>-transport.spec.ts`: unit tests using a typemoq mock of the client, following the test conventions in the root `CLAUDE.md`.

## 6. Docs and wiring

- A docs page, `docs/transports/<name>.md`, laid out like `docs/transports/rabbitmq.md`, with its snippet in `docs/snippets/<name>.ts`, a sidebar entry in `docs/.vitepress/config.mts` and a card in `docs/transports.md`. Give it a section in `docs/guide/dead-letters.md` with what looking does to its queue, and a row in the table of permissions.
- `README.md`, following the Package READMEs template in `docs/README.md` (like bus-rabbitmq's): install line with the `@node-ts/bus-core` peer, a Usage block synced from the docs snippet with a `<!-- <<< @/snippets/<name>.ts -->` marker (`pnpm docs:sync-readmes`), a Configuration table matching the configuration interface's `@default`s, and Learn more links to the docs page. No Development section: local infra goes in `docker-compose.yml`.
- Add a bullet to `## Components` in the root `README.md`, and a `minor` changeset for the package.
- Add `packages/bus-<name>/CLAUDE.md` (design, config defaults, retry semantics, local infra), and add the infra line to the root `CLAUDE.md` Commands section.

## 7. Verify

```sh
pnpm build   # other packages import bus-core from dist
pnpm exec dotenv -e test.env -- jest packages/bus-<name>
pnpm format:check
pnpm docs:typecheck && pnpm docs:build && pnpm docs:check-readmes
```

The shared suite needs the real broker running locally. If it isn't available, tell the user rather than skipping the integration test.
