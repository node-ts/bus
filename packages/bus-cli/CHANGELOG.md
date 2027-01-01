# @node-ts/bus-cli

## 2.6.0

### Patch Changes

- 4639fa0: The README says that `bus prune` also works on Google Cloud Pub/Sub and NATS.

## 2.5.0

### Patch Changes

- d3c63c9: The README says that `bus failed` works on NATS (#349) and Google Cloud Pub/Sub too.

## 2.2.0

### Minor Changes

- d22112f: `bus provision` warns about messages that the code of a bus sends but that the bus wasn't told about, so it provisions no topic or exchange for them (#483). It names each one with the lines that send it. It reads the TypeScript source of the module it's given, when that's there, and only on a transport with a topic or exchange for each message. It passes over a send that could be of several messages rather than warn wrongly.

  It does that once everything is provisioned, in a process of its own, and, except with `--strict`, not when less than 450 MB of memory is free. Without `--strict` it can't stop a deploy that worked before. `--no-sent-message-check` turns it off.

  `bus provision --strict` provisions nothing and exits with 3 when it finds one, or with 1 when it can't check, such as without the source. `--entry` names the module's source when it isn't found. The `--json` report has them in `unknownSentMessages`.

  In bus-core, `BusInstance.getProvisionedMessageNames()` returns the messages that `provision()` creates a topic or exchange for.

- d2d32f3: `bus failed` lists, replays and removes dead letters with `--source dead-letters`, on RabbitMQ, SQS, Redis and PostgreSQL. A replay puts a dead letter back in the queue of the service it failed in, and those of other services in the same queue are left alone. It needs the versions of `@node-ts/bus-core` and the transport that have `bus.listDeadLetters()`

### Patch Changes

- d22112f: `bus provision`, `bus prune` and `bus failed` can load a bus that's exported with `export default` from a module that's compiled to CommonJS. They failed, saying that the default export isn't a bus configuration.

## 2.1.0

### Minor Changes

- 888bf79: `bus failed list`, `bus failed replay` and `bus failed remove` work on the stored messages a bus has parked (#410), without printing their bodies, attributes or addresses. `bus failed list --check` exits with `3` if there are any.
- 6e2f087: Declare a message with a [Standard Schema](https://standardschema.dev), such as one from Zod, Valibot or ArkType: `defineCommand('my-app/place-order')(schema)`. The message is checked when it's created, which throws `MessageSchemaMismatch`, and when it's received, where one that doesn't match is dead-lettered at once with `ReceivedMessageSchemaMismatch`. Handlers get the schema's output, such as a `Date` from an ISO string, without generated message types. Create a message as a handler gets it in tests with `receivedMessage()`.

  Update `@node-ts/bus-messages` and `@node-ts/bus-core` together: an older `@node-ts/bus-core` doesn't apply the schema.

### Patch Changes

- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.
- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.

## 2.0.0

### Minor Changes

- c10a808: Messages can be declared without a class, with `defineCommand` and `defineEvent` (#301).

  - **New `defineCommand` / `defineEvent` and `MessageOf` in `@node-ts/bus-messages`.** `export const PlaceOrder = defineCommand('shop/place-order')<{ orderId: string; at: Date }>()` returns a factory with a static `NAME` that creates plain-object messages (`PlaceOrder({ orderId: '1', at: new Date() })`), and `MessageOf<typeof PlaceOrder>` is their type. An optional `{ version }` sets `$version`. Definitions work anywhere a message class does: `handlerFor`, `bus.send`/`publish`, class handlers' `messageType`, workflows' `startedBy`/`when`, and the startup `MessageTypesMissing` check. `MessageDeclaration`, `MessageClass` and `MessageDefinition` type anything that declares a message.
  - **`bus generate-message-types` reads `defineCommand`/`defineEvent` definitions (including a default export) and exported interfaces and type aliases with a literal `$name`**, so their Dates, Maps, Sets, bigints and nested classes are restored. It warns about every declaration with a `$name` that it skips, saying why: not exported, abstract, `$name` never set or not a literal, generic, sharing a class's `$name`, a definition inside an exported object, a class that inherits its static `NAME`, or re-exported from a file that isn't an entry file. Two interfaces with the same `$name`, and a class whose static `NAME` isn't its `$name`, fail generation.
  - A received message whose `$name` is registered in the message types but has no handler, such as an interface message handled by `withCustomHandler`, is restored as a plain object when the default `JsonSerializer` is used. Custom serializers are called as before.
  - **Breaking:** the handler registry reads a message type's static `NAME` instead of constructing it, so constructors with required arguments or side effects are no longer run at registration. Message classes must have a static `NAME` equal to their `$name`: one without it no longer type checks with `handlerFor`, `startedBy`, `when` or `Handler.messageType`, and throws `MessageNameMissing` at registration. A subclass that inherits its parent's `NAME` throws `MessageNameInherited` instead of being routed as the parent. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md).
  - **Breaking:** `SystemMessageMissingResolver` is removed. Registering a message type without a static `NAME` throws `MessageNameMissing`, which names the class and the fix, and an `undefined` message type (usually a circular import) throws it too instead of a `TypeError`.

- 874d118: Provision infrastructure at deploy time, not when the service starts (#333). A bus no longer creates anything at `initialize()`: it checks, with read-only calls, that the queues, topics, subscriptions, exchanges, tables and indexes it needs exist, and throws `ResourcesNotProvisioned` naming each missing one and how to fix it. Services can run with only the permissions to send, receive and store.

  - `bus provision <module>` in `@node-ts/bus-cli` builds the `BusConfiguration` a module exports (its default export, or `--export <name>`, as a configuration or a sync or async function returning one) and provisions it, without initializing or starting it. `--dry-run` prints the plan without connecting, `--permissions` adds each adapter's runtime permissions (an IAM policy for SQS and SNS, vhost permissions for RabbitMQ, grants for Postgres, privileges for MongoDB), and `--json` prints a versioned report described by the exported `ProvisionReport` type.
  - `bus.provision({ dryRun? })` does the same from code, and returns a `ProvisioningPlan` for each adapter. `Transport` and `Persistence` have a new optional `provision()`. Provisioning is idempotent, and creates a topic or exchange for every message in the bus' message types as well as those it handles, so a send-only service provisions the topics it publishes to.
  - `withAutoProvision()` provisions at `initialize()`, for local development and tests, and lets transports create topics or exchanges they find missing when sending. `withResourceVerification(false)` turns the startup check off.
  - A scheduler's runtime permissions allow publishing to any topic or exchange (with SQS, narrowed to `resolveTopicName`'s fixed prefix when it has one), since it sends every service's scheduled messages. RabbitMQ's runtime permissions include what its passive declares need from RabbitMQ 4.3.1, and a check the broker refuses throws the new `RabbitMqResourceCheckRefused`.
  - The SQS queue policy is only set by provisioning, and `verifyQueuePolicy: true` checks it at startup. Custom handler topics are subscribed to but never created, and SQS checks at most 10 resources at a time. The RabbitMQ retry queues are provisioned with the service queue, and the transport checks an exchange or retry queue exists before its first send, so a message isn't silently dropped.
  - `@node-ts/bus-test`'s suites provision their buses with `bus.provision()`, then initialize them without provisioning.

  **Breaking:** nothing is created at startup unless the bus is configured with `withAutoProvision()`: run `bus provision` when you deploy, or add `withAutoProvision()` for local development and tests. bus-sqs's `autoProvision` option is removed. `Persistence.initializeWorkflow()` is removed: a custom persistence creates its storage in `provision({ workflows, dryRun })` and gets the workflows in `initialize({ workflows, verifyResources })`. `Transport.initialize()` gets `verifyResources` and `autoProvision`, and must create nothing unless `autoProvision` is set. See MIGRATING.md.

- fda2f74: Every bus is now isolated from other buses in the same process (#299).

  - **Breaking:** a bus used inside another bus' handler no longer inherits the `correlationId` and sticky attributes of the message being handled, and its `failMessage()` and `returnMessage()` throw `FailMessageOutsideHandlingContext` / `ReturnMessageOutsideHandlingContext` instead of acting on the other bus' message through its own transport. Each bus has its own handling and lifecycle context, and `messageHandlingContext` is no longer exported: use `bus.getHandlingContext()` to read the message a bus is handling.
  - **Breaking:** a transport instance can only be used by one bus, since it holds one queue and one connection. `build()` throws the new `TransportAlreadyInUse` for a transport another bus uses.
  - **Breaking:** serializers and persistence can be shared by several buses. `Serializer.deserialize` and `toClass` take the bus' message types as an optional last argument, and `JsonSerializer` holds no state. Persistence adapters store and return plain JSON values, and the bus restores workflow state with its own serializer and message types, so `@node-ts/bus-postgres` and `@node-ts/bus-mongodb` no longer use `coreDependencies.serializer`. A shared persistence is disposed when the last bus that uses it is disposed.
  - **Breaking:** `defaultLoggerFactory` is replaced by `createDefaultLoggerFactory()`, so each bus has its own logger cache.
  - Generated message types are given to each bus with `Bus.configure().withMessageTypes(...messageTypes)`, which takes the `messageTypes` export of one or more generated files and can be called more than once. `mergeMessageTypes()` merges several the way the bus does.
  - `@node-ts/bus-test` exports its fixtures' generated `messageTypes`, which its suites pass to their buses.

- 7a9a212: Messages and workflow state can now use `Date`, `Map`, `Set`, `bigint` and class instances at any depth, without decorators (#294).

  - **New `@node-ts/bus-cli` package** with a `bus` command. `bus generate-message-types` reads your message classes with your project's own TypeScript, or with the TypeScript 6 it depends on when yours is version 7, which has no compiler API, and writes a plain `.ts` file mapping each `$name` to how its fields are restored, with every type keyed by its package, module and name. It compiles with any toolchain, fails with a list of problems on types it can't restore, reports other type errors as warnings, and has `--check` for CI and `--watch`.
  - **The generated file exports its types as `messageTypes`**, which you pass to the bus with `Bus.configure().withMessageTypes()` (#299): re-export it from a message library's entry, and pass the types of every library a service handles. A `$name` or type key defined differently in two of them throws `MessageTypesConflict`, and once a bus is given message types, `initialize()` throws `MessageTypesMissing` if a handled message or a workflow state has no entry.
  - Messages stay plain JSON with nothing added: Maps are written as objects, Sets as arrays and bigints as strings, so they're no longer written as `{}` or throw. Reading never throws on a payload: values that don't match their type are left as parsed, and very deep payloads are restored down to 500 levels.
  - **Breaking:** `@node-ts/bus-class-serializer` is removed, along with every use of `class-transformer` and `reflect-metadata`. Remove `withSerializer(new ClassSerializer())` and the `@Type` decorators, and generate the message types instead. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md).
  - **Breaking:** `JsonSerializer` creates received messages and workflow state from their class' prototype without running the constructor, so field initializers no longer fill in fields missing from the payload.
  - **Breaking:** `@node-ts/bus-test`'s fixtures no longer use decorators, and its suites pass the fixtures' generated message types to their buses instead of using `ClassSerializer`.

- c1b949a: Add `@node-ts/bus-nestjs`, a NestJS module for the bus (#268), for NestJS 11 and 12.

  - `BusModule.forRoot({ configure })` and `BusModule.forRootAsync({ imports, inject, useFactory })` register a bus, configured by a factory that's given a `BusConfiguration` (logging through Nest's `Logger`, with no interrupt signals) and returns it with the transport, persistence and message types. The bus is injected as `BusInstance`; named buses with `@InjectBus(name)` and `getBusToken(name)`.
  - Class handlers and workflows are providers of your modules, registered with the bus by `@BusHandler()` and `@BusWorkflow()` or by listing them in `BusModule.forFeature()`, and resolved from Nest's container for each message by `nestContainer(moduleRef)`. Function handlers and `defineWorkflow()` workflows are registered with `BusModule.forFeatureAsync()`, given the providers they close over. Request-scoped providers get a request scope per delivery of a message, so a retry gets new ones (#353), with the message and its attributes as Nest's `REQUEST` (`BusRequest`).
  - The bus is built when the application initializes, and initialized and started when it bootstraps (or by the application, with `lifecycle: 'manual'`); if that fails, it's disposed. Since `BusModule` is global, Nest stops it after the `onModuleDestroy` of every module that isn't global, and disposes it after their `onApplicationShutdown`, so release what handlers use in `beforeApplicationShutdown` or `onApplicationShutdown`. Startup fails with `BusClassNotProvided`, `BusNotRegistered`, `BusAlreadyRegistered`, `BusFeatureNotStatic` or `BusCoreVersionNotSupported`, naming the fix.
  - For a message or workflow state with a field JSON can't restore, such as a `Date`, set `generatedTypes: true` on `@BusHandler()`, `@BusWorkflow()`, `forFeature()` or `forFeatureAsync()`, which don't compile otherwise. The application then fails to start with `MessageTypesMissing` if the bus isn't given generated message types (#376).
  - `createBusForProvisioning(AppModule)` returns the application's bus, built but not initialized, for `bus provision`.

  `bus provision` in `@node-ts/bus-cli` also accepts a module that exports a built, uninitialized bus, or a function that returns one, and exits once it has printed its report, even if the module left handles open. `BusInstance.canStart` in `@node-ts/bus-core` says whether `start()` can be called: false for a send-only bus or one with a `Receiver`.

- fe2c93b: Add `bus prune`, which finds the subscriptions and bindings of a service's own queue to the topics or exchanges of messages it no longer handles, and with `--apply`, removes them (#283).

  - `@node-ts/bus-cli`: `bus prune <module> [--export <name>] [--apply] [--allow-empty] [--allow-custom-handlers] [--keep <name>] [--allow-missing] [--check] [--json]` loads the bus like `bus provision`. It only reports unless given `--apply`, prints what it finds before removing it, removes only what it printed, and exits with `3` under `--check` when something would be removed. If anything can't be removed, it reports what was removed and what failed, then exits with `1`. The JSON report is the exported `PruneReport` (`formatVersion: 1`). Run it after a rollout; to roll back, run `bus provision` with the old version.
  - `@node-ts/bus-core`: `bus.prune({ apply, only, keep, allowEmpty, allowCustomHandlersWithoutTopic, allowMissing })` calls the new optional `Transport.prune(options)`, which takes `TransportPruneOptions` and returns a `PruningPlan` (`{ adapter, resources, removed, failed, notFound }`). `only` limits removal to an approved list, and `keep` names topics or exchanges to leave, since a subscription or binding made by hand with default settings can't be told apart from the bus' own. It throws `PruneResourcesMissing`, removing nothing, when the queue isn't subscribed or bound to everything in `keep` or, unless `allowMissing` is set, everything the bus handles, so run it with the service's version and exact environment. It throws `PruneRefused` for a send-only bus or a scheduler, a bus that handles no message unless `allowEmpty` is set, and a bus with a custom handler that has no `topicIdentifier` unless `allowCustomHandlersWithoutTopic` is set, and `PruneIncomplete`, with what was removed and what failed, when anything couldn't be removed.
  - `@node-ts/bus-sqs`: `SqsTransport.prune()` lists the queue's subscriptions with `ListSubscriptions` and unsubscribes those to topics the bus no longer handles, leaving any with raw message delivery, a filter policy, a redrive policy or a subscription role, or to a topic outside the accounts and regions of the bus' own topics. It needs `sns:ListSubscriptions` on `*`, `sns:GetSubscriptionAttributes`, `sns:Unsubscribe` and, for topics in other accounts, `sns:ListSubscriptionsByTopic`.
  - `@node-ts/bus-rabbitmq`: `RabbitMqTransport.prune()` lists the queue's bindings through the management API at the new `managementUrl` option and unbinds those from fanout exchanges the bus no longer handles. It needs a user with the management tag and access to the vhost, plus `write` on the queue and `read` on the exchanges.

  Nothing ever deletes a topic, exchange or queue, or touches another service's queue.

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- 38f56bf: A bus only needs generated message types, from `withMessageTypes()` and `@node-ts/bus-cli`, if its messages or workflow state have fields JSON can't restore. Strings, numbers, booleans, and objects and arrays of them don't need any (#376).

  - Without `withMessageTypes()`, the compiler rejects the messages and state that need message types. In plain JavaScript nothing is checked, so Dates arrive as ISO strings.
  - Once `withMessageTypes()` is called, even with no arguments, every handled message and workflow state needs an entry, or `initialize()` throws `MessageTypesMissing`.
  - A bus without message types logs a warning, once for each message or state, when it sends a message it also handles, or saves workflow state, with a value JSON can't restore that the compiler couldn't see, such as a `Date` in a field typed `any`. It names the message's field, but no keys inside it, which can be data.
