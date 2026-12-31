# @node-ts/bus-core

## 2.5.0

### Minor Changes

- 079d0a8: **Breaking:** `defaultRecoverability()` throws `UnrecoverableErrorTypeInvalid` when something in `unrecoverable` isn't a class of error, such as the `undefined` left by a removed export or a circular import. Before, the policy could fail for every message, which dead-lettered each on its first failure.

  See [Changes since 2.0](https://node-ts.github.io/bus/upgrading/v2#defaultrecoverability-checks-unrecoverable).

- 079d0a8: **Breaking:** `signal` and `addTelemetryFields()` are always there in the type of a handler's context, and `onSettled()` in that of middleware, as they were on a running bus (#535). Handlers can call `ctx.addTelemetryFields({ orderId })` without `?.`. Only a fake context that a test writes out by hand has to change: use `handlerContext()` or `workflowContext()`, which already have them.

  See [Changes since 2.0](https://node-ts.github.io/bus/upgrading/v2#handler-contexts-always-have-signal-and-addtelemetryfields).

- 079d0a8: **Breaking:** a custom transport must implement `sendToAddress()` and `assertSendable()`, which were optional (#535). Without them, a reply failed once a request arrived, and a message that the broker always refuses could be retried for ever. `build()` now throws `TransportMethodsMissing`, which names what's missing. Every released 2.x transport of `@node-ts` has both, so those keep working. `TransportReplyNotSupported` is removed, as nothing throws it any more.

  See [Changes since 2.0](https://node-ts.github.io/bus/upgrading/v2#custom-transports-need-two-more-methods).

### Patch Changes

- d3c63c9: The README lists the NATS (#349) and Google Cloud Pub/Sub transports, and the API reference covers NATS.
- 7928a89: The README, `AGENTS.md` and API reference declare messages with `defineCommand()` and `defineEvent()`, and name their fields where they're created, as in `ReserveRoom({ roomId, bookingId })` (#528). Message classes work as before.
- c01fe64: The documentation of `Transport.fail()` and `returnMessage()` says what to do with a message whose lease has ended: leave it as it is, and let the next delivery decide (#531).
- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

## 2.4.0

### Minor Changes

- e3b7f78: The context of `bus.transaction()` has `failTransaction()`, which rolls the transaction back even if its work resolves. `bus.transaction()` then rejects with `TransactionRolledBack`, and a message whose handler called it is retried. A library can use it so that nobody commits half of its work by catching its error (#521).
- 338f264: Start or continue a workflow by a key (#518). Give `startedBy` a mapping, and there's one instance for each order, customer or document, however many messages arrive at once:

  ```ts
  defineWorkflow(OrderState).startedBy(
    OrderPlaced,
    { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'ignore' },
    async (_message, { orderId }, ctx) => ctx.send(new ChargeCard(orderId))
  )
  ```

  - `ifRunning` says what a message does when its key has a running instance: `'ignore'` it, or `'continue'` the instance with it, for messages that can arrive in any order. It works in class workflows too, whose `mapper.startedBy()` takes the mapping last.
  - A completed instance keeps its key, so a late copy can't start it again. `ifCompleted: 'startNew'` starts another.
  - `when` takes `ifNotFound: 'retry'`, which retries a message that arrives before its workflow has started, rather than ignoring it.
  - A message without a usable key is dead-lettered with `WorkflowKeyInvalid`, and a handler that changes the key with `WorkflowKeyChanged`. No key is ever logged.
  - A message whose key is held by one that's still being handled waits for a second at most, and is then tried again later. It's never dead-lettered for that.
  - `testWorkflow()` follows the same rules.

  Nothing changes for workflows without a key. To give one that's in use a key, update the persistence package too, and run `bus provision` with the new version before you start it. A custom persistence needs `insertWorkflowState()` for it, and is refused at startup without it. [One instance for each key](https://node-ts.github.io/bus/guide/workflows/creating-a-workflow#one-instance-for-each-key) has the rest.

### Patch Changes

- 89295c7: The README, the `AGENTS.md` and the errors that suggest a persistence mention `@node-ts/bus-mysql` (#519).

## 2.3.0

### Minor Changes

- 42d1523: Report each message a service handles as one wide event (#514): a single record with its name and ids, the handlers, the attempt, how long it waited and took, the messages it sent, any error, and how it ended. Pass it on to the logger or observability tool you already use, and sample it at high throughput:

  ```ts
  Bus.configure().withWideEvents(event => logger.info(event), {
    // 1% of the successes, those that took over a second, and every failure
    sampleSuccesses: 0.01,
    slowerThanMs: 1_000
  })
  ```

  - Handlers, workflow handlers and middleware add fields of their own with `ctx.addTelemetryFields?.({ customerId })`. In tests, `handlerContext()`, `workflowContext()` and `testWorkflow()` keep them in `telemetryFields`.
  - Middleware can find out how a message was settled with `context.onSettled?.(message => …)`, and choose the async context of what `bus.start()` leaves running with a `background` function.
  - An event never holds a message's body, attributes or return address, or a workflow's state. The text of an error can hold anything that your code puts there.

  Nothing changes for a bus that doesn't call `withWideEvents()`, and transports, persistences and fake contexts of your own still compile. A custom transport can call the `reportUnreadableMessage()` that `initialize()` is given, so that messages it can't read are reported too. [Wide events](https://node-ts.github.io/bus/guide/wide-events) has the rest.

### Patch Changes

- f54e741: Add an `AGENTS.md` for coding agents: `@node-ts/bus-core` has one on how to write messages, handlers, workflows and their tests, and a new service from `create-bus-app` has one that leads to it. Mention `node_modules/@node-ts/bus-core/AGENTS.md` in the `AGENTS.md` of an application you have (#513).
- f54e741: Describe the packages as the service bus they are, in their npm description, keywords and README (#513).
- f54e741: Add JSDoc to the exports that had none, and links to the docs from `Bus`, `handlerFor` and `defineWorkflow` (#513).
- Updated dependencies [f54e741]
  - @node-ts/bus-messages@2.3.0

## 2.2.0

### Minor Changes

- e8b71fa: `bus.health()` says how a bus is doing, for the health probes of Kubernetes, Amazon ECS and others, and for alerts (#382). It works from what the bus and its adapters already know, so it asks the broker and database nothing and takes microseconds.

  - `live` is for a liveness probe. It's only false once the transport has given up on its connection for good.
  - `ready` is for a readiness probe. It becomes true once the bus has been seen receiving, and stays true until the bus stops, so a new version that can't receive holds up its rollout.
  - `status` is for alerts. It's `unhealthy` once the broker or database has been down for 5 seconds.

  An outage only changes `status`, so it restarts nothing and doesn't take an API in the same process out of its load balancer. The result also says how many messages are being handled, and for how long. It holds no hosts, users, or names of queues or messages. [The docs](https://node-ts.github.io/bus/guide/health-checks) have examples, and how soon each transport and persistence notices an outage.

  Update the transport, the persistence and `@node-ts/bus-core` together. With an older transport, the bus only goes by reads that fail. The types of the new adapters need `ConnectionHealth` from the new `@node-ts/bus-core`, so with an older one they don't compile unless `skipLibCheck` is on.

  A custom transport or persistence can implement `connectionHealth()`, which is optional. `transportConnectionTests` of `@node-ts/bus-test` tests it on a transport that has it, and with `noticesFrozenBroker: true`, also when the broker stops answering. The new `persistenceConnectionTests` tests what `bus.health()` reports with a persistence.

  On SQS, the first request for messages after each `start()` is now a short poll, so that the bus knows at once whether it can receive. It's one more request each time.

- d22112f: `bus provision` warns about messages that the code of a bus sends but that the bus wasn't told about, so it provisions no topic or exchange for them (#483). It names each one with the lines that send it. It reads the TypeScript source of the module it's given, when that's there, and only on a transport with a topic or exchange for each message. It passes over a send that could be of several messages rather than warn wrongly.

  It does that once everything is provisioned, in a process of its own, and, except with `--strict`, not when less than 450 MB of memory is free. Without `--strict` it can't stop a deploy that worked before. `--no-sent-message-check` turns it off.

  `bus provision --strict` provisions nothing and exits with 3 when it finds one, or with 1 when it can't check, such as without the source. `--entry` names the module's source when it isn't found. The `--json` report has them in `unknownSentMessages`.

  In bus-core, `BusInstance.getProvisionedMessageNames()` returns the messages that `provision()` creates a topic or exchange for.

- d2d32f3: `bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()` act on the dead letters of a service, without a script for each broker. Several services can share a dead letter queue: those of others are only counted. A replay or removal says which ids it didn't find, and whether that's because it couldn't see all dead letters. A transport of your own supports them with `deadLetters`, and `deadLetterTests` checks it.
- 74d4634: Send messages again and again, on a cron schedule or at an interval (#385). Declare one with `defineSchedule()` and add it with `withSchedule()`:

  ```ts
  const nightlyReport = defineSchedule('nightly-report', {
    cron: '0 2 * * *',
    timeZone: 'Australia/Sydney',
    send: ({ scheduledFor }) =>
      GenerateReport({ asOf: scheduledFor.toISOString() })
  })

  Bus.configure().withPersistence(persistence).withSchedule(nightlyReport)
  ```

  Each time is sent for once, however many instances run, and after downtime only the latest that was missed is. It needs a persistence with transactions, such as `PostgresPersistence` or `MongodbPersistence` on a replica set, but not `withOutbox()`. Run `bus provision` before you deploy the first schedule. `occurrencesOf()` lists a schedule's times. If you use `@node-ts/bus-postgres`, upgrade it too: an older version works, but one frozen process can then stop every schedule on every instance. [Recurring messages](https://node-ts.github.io/bus/guide/recurring-messages) has the rest.

  Nothing changes for a bus without schedules. `beginTransaction()` of a custom persistence is given `timeoutMs` for a schedule, which it may ignore.

- c0a2a99: A message is no longer delivered again while a slow handler is still working on it (#383). On SQS, PostgreSQL and Redis, the bus renews its visibility timeout every third of it while it's being handled, for up to 5 minutes. Change that with `withMaxLeaseRenewal()`, where `0` turns it off. `ctx.signal` is aborted when the message can't be held any longer. Update the transport and `@node-ts/bus-core` together: an older one of either renews nothing.

  What changes when you upgrade:

  - **A handler that never finishes is tried again later.** With the default timeout of 30 seconds, its first retry comes after about 5.5 minutes instead of 30 seconds, and it's dead-lettered after about 55 minutes instead of 5 (on SQS, about 80 instead of 8). Give the calls it makes a timeout, or lower `withMaxLeaseRenewal()`.
  - **On SQS, the service needs `sqs:GetQueueAttributes` on its queue.** Without it, the bus logs a warning and renews nothing, as before. `bus provision --dry-run --permissions` prints the policy. The bus reads the queue's own visibility timeout with it, also when you raise that while the service runs. Restart the service after you lower it.
  - **On PostgreSQL, a pool that you share with the transport** needs more connections than the bus' concurrency, or there's none left to renew with.

  A custom transport can implement `leaseMs` and `renewLease()`, and check them with `transportLeaseTests()` from `@node-ts/bus-test`. Without them it works as it did.

- c0a2a99: `withShutdownTimeout(25_000)` gives the bus a deadline to stop (#383). `stop()` and `dispose()` share it. Shortly before it's up, `ctx.signal` is aborted with `BusShuttingDown` so that handlers can stop, and their messages go back to the queue. Then the bus closes its connections, even if a handler hangs, and a handler that's still running can't save or send anything. Sends outside a handler after `stop()` reject with `SendTimedOutAtShutdown` instead of waiting for a broker or database that doesn't answer. A `transaction()` rejects with `ShutdownTimeoutPassed` if nothing of it was kept, or with `TransactionOutcomeUnknown` if it may have been. In NestJS that includes `beforeApplicationShutdown` and `onApplicationShutdown`, but not `onModuleDestroy`.

  There's no limit unless you set one. Set it 5 seconds below what your platform gives the process, which is 30 seconds by default on Kubernetes and Amazon ECS.

- d22112f: Say how to fix a send of a message whose topic or exchange wasn't provisioned (#483). The error names the message and says to add it to `withSentMessages()` and run `bus provision`.

  The errors are the same ones as before, so code that checks for them keeps working. RabbitMQ and Azure Service Bus reject with `ResourcesNotProvisioned`, which now has the message's name in `messageName`. SQS rejects with SNS' `NotFoundException`, or with its `AuthorizationErrorException` when the service isn't allowed to publish to the topic, and Azure Service Bus with the client's `UnauthorizedAccess` error when it isn't allowed to send. Those have the explanation added to their message. A refusal doesn't say that the topic is missing, only that it can be.

- d22112f: Refuse to start when the topic or exchange of a message the bus sends doesn't exist, with `withResourceVerification({ sentMessages: true })` (#483). `initialize()` then throws a `ResourcesNotProvisioned` that names each one that's missing, rather than each send failing later. It covers the messages in `withSentMessages()` and the bus' message types, and works on a send-only bus.

  It's off by default, since a service may run today with a missing topic that it never sends to. On SQS it needs the `sns:GetTopicAttributes` permission, which the policy that `bus provision --permissions` prints includes once it's on. When the service isn't allowed to check a topic, `initialize()` throws `SqsTopicCheckRefused`, `RabbitMqResourceCheckRefused` or `AzureServiceBusTopicCheckRefused` instead. A custom transport with `hasMessageTopics` supports it by implementing `findMissingMessageTopics()`.

### Patch Changes

- 14049eb: Delayed messages leave on time again once the persistence is back after an outage (#499). Sending them stayed paused until one had been sent, so the first one due after the outage could leave up to a minute late. It now resumes with the first claim that works, even if nothing is due.

## 2.1.0

### Minor Changes

- 6e2f087: Declare a message with a [Standard Schema](https://standardschema.dev), such as one from Zod, Valibot or ArkType: `defineCommand('my-app/place-order')(schema)`. The message is checked when it's created, which throws `MessageSchemaMismatch`, and when it's received, where one that doesn't match is dead-lettered at once with `ReceivedMessageSchemaMismatch`. Handlers get the schema's output, such as a `Date` from an ISO string, without generated message types. Create a message as a handler gets it in tests with `receivedMessage()`.

  Update `@node-ts/bus-messages` and `@node-ts/bus-core` together: an older `@node-ts/bus-core` doesn't apply the schema.

- 888bf79: Park stored messages that can't be sent (#410). With `withDelayedDelivery({ parkAfterRefusals: 300 })`, the bus stops trying to send a delayed or outbox message once its transport has refused it that often, because its queue doesn't exist, it's too large or its address isn't one the transport sends to. The message is kept with its error, and an outage never parks one. List, replay and remove them with `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()`, or with `bus failed` from `@node-ts/bus-cli`.

  It's off by default. On Postgres it needs a new column: set it, run `bus provision` with that configuration, and then start the service with it. `initialize()` fails if the column is missing, the persistence can't park messages, or the bus is send-only or has a receiver, so it never sends them. Buses on 2.0 can share the database.

- 6a2a509: The bus logs an error, which names the message, when a handler ends the outbox's Postgres transaction, such as with `commit` or an ORM's own `transaction()` (#380). Nothing fails that didn't before, but from 3.0 it will. [Using an ORM with the outbox](https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own) shows what to do for each library. Update both packages, or the error only has the message's id.

  `Persistence.beginTransaction()` is given the name of the message, to use in logs.

### Patch Changes

- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.
- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
- 74ef20a: The default logger prints the error that a handler threw, with its stack, when a message fails and is retried. It used to print `[Object]`, and only the stack of the bus' own error (#252).
- Updated dependencies [7bef0ae]
- Updated dependencies [9eb32a3]
- Updated dependencies [6e2f087]
  - @node-ts/bus-messages@2.1.0

## 2.0.0

### Major Changes

- 8a7c3f3: **Breaking:** every `BusConfiguration` builder method now throws `BusAlreadyInitialized` when it's called after `build()`. `asSendOnly`, `withConcurrency`, `withContainer` and `withReceiver` used to be silently ignored at that point, as did the methods that `withMiddleware`, `withRecoverability` and `withInterruptSignals` replace. Configure the bus fully before calling `build()` (#275).
- 8a7c3f3: Fix and clean up bus-core types and logging (#286):

  - **Breaking (types only):** the `WorkflowHandler` type now has the parameter order the bus actually calls it with: `(message, workflowState, attributes)`. Code written against the old order already received the wrong values at runtime.
  - The default `DebugLogger` now writes warn, error and fatal to the console (stderr) when `DEBUG` isn't enabled for the namespace, so errors such as those thrown in workflows are visible by default.
  - Workflow names appear in logs again.
  - `withHandler` reads a `messageType` getter from a class handler's prototype instead of constructing the handler.
  - The `alscontext` and `reflect-metadata` dependencies are removed; each bus' handling context uses `node:async_hooks` `AsyncLocalStorage` directly.

- 8a7c3f3: **Breaking:** Node.js 24 is now the minimum supported runtime (`engines.node >=24`). The packages are compiled against `@tsconfig/node24` (ES2024), and their dependencies have been upgraded to current versions (#279).

  Every `@node-ts/bus` package is released as 2.0.0, and the adapters now peer on `@node-ts/bus-core` `^2.0.0`, so upgrade them together. See the [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md).

### Minor Changes

- a67d9cb: A message that keeps stopping the process that handles it, or that always outlasts the time the transport gives it, is now moved to the dead letter queue instead of being delivered again without end (#372). After 10 deliveries in a row that ended without the message being settled, the next one dead-letters it, without running middleware or handlers, with a `MessageAbandoned` in its failure. Set how many with `withAbandonedMessageLimit()`. Failures that the bus catches are still only counted by the recoverability policy.

  `RabbitMqTransport`, `PostgresTransport` and `RedisTransport` count those deliveries. A transport reports them in the new optional `TransportMessage.abandonedDeliveries`, and implements the new optional `Transport.setAside()`, so that messages that were being handled beside such a message aren't dead-lettered with it. `transportCrashTests` in `@node-ts/bus-test` tests both, as does `transportConnectionTests` with `countsAbandonedDeliveries`.

- 9477922: Class handlers and workflows the container can't resolve are found when the bus starts, not when a message arrives for them (#356):

  - `ContainerAdapter` has an optional `isRegistered(type)`, which says whether `get` can return an instance of a class, such as `type => container.isBound(type)` with inversify. When the adapter has it, `initialize()` calls it for every class handler and class workflow, before connecting or provisioning anything, and throws the new `ContainerRegistrationsMissing`, listing every class it returns `false` for. Leave it out if the container constructs classes that aren't registered.
  - `nestContainer()` in `@node-ts/bus-nestjs` implements it, so a class added in the `configure` or `useFactory` of `BusModule` that isn't a provider now stops the application from starting. Classes registered in any other way still throw `BusClassNotProvided`.

  **Breaking:** without a container, `build()` also throws `ContainerNotRegistered` for a class workflow whose constructor takes arguments, as it does for a class handler. The bus used to construct it with no arguments. Optional parameters count, and those with a default value don't. The error's `classHandlerName` is now `className`. See `MIGRATING.md`.

- 1b0b9da: **Breaking:** class workflow handlers are type checked like `defineWorkflow` handlers (#303). `startedBy(Message, 'handler')` and `when(Message, 'handler')` only compile when the named method takes that message, the workflow state, attributes and `HandlerContext` it's called with, and returns changes to the workflow state or nothing, with no fields at any depth that aren't in the state. A method with an annotated return type is checked against the annotation. The compiler names the problem at the `startedBy` or `when` call, and a misspelt name lists the workflow's methods.

  Code that compiled before may now be rejected:

  - `configureWorkflow` must type its mapper with its own workflow class, such as `WorkflowMapper<OrderState, OrderWorkflow>`. A mapper typed with `any` or `this` accepts no handler name, and one typed with a different workflow class doesn't compile.
  - Handler methods must be public. Protected and private methods can't be named.
  - A generic workflow (`class OrderWorkflow<TState extends OrderState> extends Workflow<TState>`) must type its mapper with a concrete state, such as `WorkflowMapper<OrderState, OrderWorkflow<OrderState>>`, since a handler can't be checked against a state that's still a type parameter.

  `WorkflowHandler`'s parameters are now required, `completeWorkflow()` and `discardWorkflow()` return `WorkflowStateChange<TState>`, and the mapper's `onStartedBy` and `onWhen` store handler names as `string` (`OnWhenHandler` no longer takes type arguments).

  For both class and function workflows, a handler that returns into a field typed `unknown`, `object` or `Record<string, unknown>` may now return any nested object there, and a handler that returns `any` is no longer rejected.

- 6526bac: **Breaking:** the bus reads a class workflow's `configureWorkflow()` without creating the workflow (#354). It's called once when the bus provisions or initializes, on an instance created from the class' prototype without running its constructor, and the workflow is only resolved from the container, or constructed, to handle a message. A request-scoped workflow, or one whose dependencies have side effects, is no longer created with no message just to read its mapping.

  A `configureWorkflow()` that uses the workflow's fields or injected dependencies now finds them `undefined`; if it throws, `provision()` or `initialize()` throws the new `WorkflowConfigurationFailed`, naming the workflow. `startedBy` and `when` throw the new `WorkflowMappingInvalid`, which it wraps, when given no message, a handler name that isn't a string, or a lookup without a `lookup` function or `mapsTo` field, so a value read from a field fails at startup rather than on every message. A `configureWorkflow` declared as an arrow function property must become a method. A workflow the container can't resolve now fails the messages it handles with `WorkflowHandlerFailed`, as a class handler does, rather than failing `initialize()`. `testWorkflow()` reads `configureWorkflow()` the same way, so `createWorkflow` is only called for each message. See `MIGRATING.md`.

- ab6063a: A bus can connect again after a failure, be started while it's stopping, and be disposed when its broker or database doesn't answer (#430).

  - After `initialize()`, `provision()` or `prune()` rejects because the broker can't be reached, calling it again connects again. Each attempt rejects with its own error, and a failed one leaves no connection open. Before, the RabbitMQ transport never settled.
  - The bus runs `initialize()`, `provision()`, `prune()`, `start()` and `stop()` one at a time, so calling two at once is safe. A `start()` during a `stop()` starts once the bus has stopped.
  - `dispose()` can be called in any state. It stops receiving, waits for your code that had begun by then (handlers, middleware and the work of a `transaction()`) for as long as it takes, and then gives the broker and database 25 seconds to answer. After that it closes the connections anyway, so the process can exit, and logs the messages it was still settling, which are delivered again. Before, a process whose broker stopped answering often never ended.
  - `@node-ts/bus-rabbitmq`: messages that were received but not yet handled when the service queue was deleted aren't lost when the bus stops. They're put back on the queue if it's there again, or else dead-lettered. The same goes for a queue that's lost when its node is removed from the cluster.
  - `stop()` waits for the same things. If the broker or database doesn't answer in time, it logs an error and resolves with the bus still `stopping`. Before, it never settled.
  - `@node-ts/bus-test`: the new `transportConnectionTests` checks all of this for a transport, through a TCP proxy that it takes down and freezes. `UnreliableServer` is that proxy.
  - `@node-ts/bus-core` exports `closeOrDestroy()`, for the `dispose()` of a transport or persistence.

  **Breaking:**

  - `Transport.dispose()` and `Persistence.dispose()` are passed `{ signal }`. Once it's aborted, which can be while other calls are in progress, they must destroy their connections.
  - If `start()` rejects, the bus is stopped, so call `start()` again. `stop()` isn't needed first.
  - Every lifecycle method throws `InvalidOperation` after `dispose()`, and an `initialize()` in progress rejects with it.
  - `dispose()` closes the persistence even if closing the transport fails, and then rejects.

- 809e88a: `ContainerAdapter.get(type, context)` is also given the delivery being handled, as `context.transportMessage`, so a container can scope what it resolves to one delivery of a message (#353). Every class handler and workflow that handles a delivery is given the same `transportMessage`, and each retry or send of the message a new one. Key per-message scopes on it rather than on `context.message`, which `InMemoryQueue` hands out again on a retry and which can be sent more than once. The context's type is exported as `ContainerContext`. A custom transport or `Receiver` must return a new `TransportMessage` for each delivery, as every transport in this repo does.
- c10a808: Messages can be declared without a class, with `defineCommand` and `defineEvent` (#301).

  - **New `defineCommand` / `defineEvent` and `MessageOf` in `@node-ts/bus-messages`.** `export const PlaceOrder = defineCommand('shop/place-order')<{ orderId: string; at: Date }>()` returns a factory with a static `NAME` that creates plain-object messages (`PlaceOrder({ orderId: '1', at: new Date() })`), and `MessageOf<typeof PlaceOrder>` is their type. An optional `{ version }` sets `$version`. Definitions work anywhere a message class does: `handlerFor`, `bus.send`/`publish`, class handlers' `messageType`, workflows' `startedBy`/`when`, and the startup `MessageTypesMissing` check. `MessageDeclaration`, `MessageClass` and `MessageDefinition` type anything that declares a message.
  - **`bus generate-message-types` reads `defineCommand`/`defineEvent` definitions (including a default export) and exported interfaces and type aliases with a literal `$name`**, so their Dates, Maps, Sets, bigints and nested classes are restored. It warns about every declaration with a `$name` that it skips, saying why: not exported, abstract, `$name` never set or not a literal, generic, sharing a class's `$name`, a definition inside an exported object, a class that inherits its static `NAME`, or re-exported from a file that isn't an entry file. Two interfaces with the same `$name`, and a class whose static `NAME` isn't its `$name`, fail generation.
  - A received message whose `$name` is registered in the message types but has no handler, such as an interface message handled by `withCustomHandler`, is restored as a plain object when the default `JsonSerializer` is used. Custom serializers are called as before.
  - **Breaking:** the handler registry reads a message type's static `NAME` instead of constructing it, so constructors with required arguments or side effects are no longer run at registration. Message classes must have a static `NAME` equal to their `$name`: one without it no longer type checks with `handlerFor`, `startedBy`, `when` or `Handler.messageType`, and throws `MessageNameMissing` at registration. A subclass that inherits its parent's `NAME` throws `MessageNameInherited` instead of being routed as the parent. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md).
  - **Breaking:** `SystemMessageMissingResolver` is removed. Registering a message type without a static `NAME` throws `MessageNameMissing`, which names the class and the fix, and an `undefined` message type (usually a circular import) throws it too instead of a `TypeError`.

- 674720e: Workflows can be declared with plain functions using `defineWorkflow(State)`, as an alternative to a class that extends `Workflow` (#302). `.startedBy(Message, handler)`, `.when(Message, handler)` and `.when(Message, { lookup, mapsTo }, handler)` add handlers that get the message, the read-only state and a `WorkflowContext`: the handler context plus the message's `attributes`, `complete()` and `discard()`. Message types and `mapsTo` keys are type checked, and so is the returned state: fields of the wrong type, and fields at any depth that aren't in the state, don't compile, except in a handler declared with a type annotation, which is checked against its annotation (see the workflows guide). Pass the result to `withWorkflow()`, alongside class workflows in the same call or instead of them; it's persisted, retried and checked for message types the same way and needs no container. To unit test a handler, get it with `workflow.startedByHandler(Message)` or `workflow.whenHandler(Message)` and call it with a context from the new `workflowContext()` helper.

  Workflow handlers of either style can return a copy of the state (`{ ...state, orderId }`): the bus now always keeps the `$workflowId`, `$version` and `$name` it manages, whatever a handler returns for them.

  bus-test's `workflowStateRoundTripTests` now also round trips the state of a workflow declared with `defineWorkflow`.

- 2be98fa: Add delayed delivery (#258). `send()` and `publish()`, on the bus and on a handler context, take `deliverAfter` (milliseconds) or `deliverAt` (a `Date`) next to the message attributes, in the new `SendOptions` type; the two can't be given together. The outgoing middleware runs once, then the message is stored in the bus' persistence with the attributes, headers and `messageId` the middleware left it with, and every started bus sends the due messages in its persistence to the transport, on any transport. Buses claim due messages with a lease, compared with the database's clock, so instances that share a persistence send each message once. Each message is deleted as soon as it's sent, and never otherwise. A message that fails to send is retried each time its lease ends, waiting up to 5 minutes, without holding up the others. When two different messages fail in a row, or the store can't be read, scheduled sends pause, and the bus tries one message after a second, doubling up to a minute, until one is sent: a broker outage pauses scheduled sends until it's fixed, and nothing is dropped. `withDelayedDelivery({ dispatch: false })` turns sending off for a bus, so a dedicated scheduler, configured with `asScheduler()`, which doesn't read a queue, can send every service's scheduled messages. Send-only and `Receiver` buses only store messages, for a started bus on the same persistence to send, so every bus sharing a persistence must use the same broker. A delayed message is stored under its `messageId`; one whose id is already scheduled isn't stored, and the bus logs a warning.

  - `Persistence` has new optional `storeOutgoingMessages`, `claimDueOutgoingMessages`, `deleteOutgoingMessages`, `releaseOutgoingMessages` and `durable` members. `InMemoryPersistence` implements them and isn't durable, so a bus that uses it logs a warning on its first delayed send. A delayed send on a persistence without them throws `DelayedDeliveryNotSupported`, as does one from a send-only or `Receiver` bus whose persistence isn't durable and isn't shared with another bus in the process, since nothing would send it. Invalid times throw `InvalidDeliveryOptions`.
  - `PostgresPersistence` stores scheduled messages in an `outgoing_messages` table in its schema (Postgres 9.5 or later), and `MongodbPersistence` in an `outgoingmessages` collection. `bus provision` creates them.
  - `RabbitMqTransport` has no service, retry or dead letter queues when the bus only sends: a send-only bus, or a scheduler configured with `asScheduler()`.
  - `@node-ts/bus-test` adds `scheduledMessageRoundTripTests(persistence)`, which checks a persistence's outgoing message store and that buses sharing it deliver each scheduled message once.

  **Breaking:** a bus now prepares its persistence even when it's send-only, and `initialize()` initializes it when the persistence stores outgoing messages, even if the bus has no workflows. A started bus checks such a persistence for due messages every second, and `dispose()` disposes it unless another bus still uses it. A send-only bus configured with `PostgresPersistence` or `MongodbPersistence` now connects at `initialize()` and closes the connection, or a pool you passed in, at `dispose()`. A bus without workflows that uses them needs a reachable database at startup too, with the outgoing messages table or collection that `bus provision` creates.

- 874d118: Provision infrastructure at deploy time, not when the service starts (#333). A bus no longer creates anything at `initialize()`: it checks, with read-only calls, that the queues, topics, subscriptions, exchanges, tables and indexes it needs exist, and throws `ResourcesNotProvisioned` naming each missing one and how to fix it. Services can run with only the permissions to send, receive and store.

  - `bus provision <module>` in `@node-ts/bus-cli` builds the `BusConfiguration` a module exports (its default export, or `--export <name>`, as a configuration or a sync or async function returning one) and provisions it, without initializing or starting it. `--dry-run` prints the plan without connecting, `--permissions` adds each adapter's runtime permissions (an IAM policy for SQS and SNS, vhost permissions for RabbitMQ, grants for Postgres, privileges for MongoDB), and `--json` prints a versioned report described by the exported `ProvisionReport` type.
  - `bus.provision({ dryRun? })` does the same from code, and returns a `ProvisioningPlan` for each adapter. `Transport` and `Persistence` have a new optional `provision()`. Provisioning is idempotent, and creates a topic or exchange for every message in the bus' message types as well as those it handles, so a send-only service provisions the topics it publishes to.
  - `withAutoProvision()` provisions at `initialize()`, for local development and tests, and lets transports create topics or exchanges they find missing when sending. `withResourceVerification(false)` turns the startup check off.
  - A scheduler's runtime permissions allow publishing to any topic or exchange (with SQS, narrowed to `resolveTopicName`'s fixed prefix when it has one), since it sends every service's scheduled messages. RabbitMQ's runtime permissions include what its passive declares need from RabbitMQ 4.3.1, and a check the broker refuses throws the new `RabbitMqResourceCheckRefused`.
  - The SQS queue policy is only set by provisioning, and `verifyQueuePolicy: true` checks it at startup. Custom handler topics are subscribed to but never created, and SQS checks at most 10 resources at a time. The RabbitMQ retry queues are provisioned with the service queue, and the transport checks an exchange or retry queue exists before its first send, so a message isn't silently dropped.
  - `@node-ts/bus-test`'s suites provision their buses with `bus.provision()`, then initialize them without provisioning.

  **Breaking:** nothing is created at startup unless the bus is configured with `withAutoProvision()`: run `bus provision` when you deploy, or add `withAutoProvision()` for local development and tests. bus-sqs's `autoProvision` option is removed. `Persistence.initializeWorkflow()` is removed: a custom persistence creates its storage in `provision({ workflows, dryRun })` and gets the workflows in `initialize({ workflows, verifyResources })`. `Transport.initialize()` gets `verifyResources` and `autoProvision`, and must create nothing unless `autoProvision` is set. See MIGRATING.md.

- 7c0c781: A service on a real broker ends by itself after one Ctrl+C or `SIGTERM` (#447). The bus finishes the messages being handled and then disposes itself, where it only stopped before, so its connections kept the process running. A second signal ends the process at once, unless it arrives within a second of the first, since npm, nodemon and others can pass one Ctrl+C on several times.

  - If something else listens for the signal, the bus logs a warning when it hasn't been disposed 5 seconds after it stopped.
  - As process 1 of a container, a signal that arrives while the bus is connecting ends the process, where Linux ignored it.
  - `stop()` on a bus that's stopping waits for that, and on one that's stopped or was never started it resolves. Before, it threw `InvalidBusState`, which could end a process that called it on a signal.

  **Breaking:** the bus can't be used again after a signal, unless your application listens for that signal too. The bus then only stops, as before, and your application can send until it calls `bus.dispose()`. See `MIGRATING.md`.

- ebc5ca5: A service bundled with esbuild as an ES module no longer throws `Dynamic require of "node:util" is not supported` when it starts (#379). `@node-ts/bus-core` needs no options, and the drivers of most adapters need a banner: see [Bundling](https://node-ts.github.io/bus/guide/bundling) for what each package needs, and for AWS Lambda.

  **Breaking:** the default logger no longer uses the `debug` package. `DEBUG` takes the same patterns, and output that's piped to a file is the same. In a terminal, logs now start with the time instead of being coloured and ending with `+0ms`, and `DEBUG_*` variables such as `DEBUG_DEPTH` do nothing.

  A minified service also works without keeping class names. A send-only bus with message types provisions its topics, where some minifiers made it provision none. `withHandler()` accepts a class with no name, and `withWorkflow()` accepts different classes with the same name.

  **Breaking:** `jest.mock('node:crypto')` and `jest.mock('node:timers/promises')` no longer reach the bus. Replace the function on the module instead, such as with `jest.spyOn(crypto, 'randomUUID')`.

- 8362a5d: **Breaking:** each package now has an `exports` map, so only the package root can be imported. Deep imports such as `@node-ts/bus-core/dist/...` now fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`, so import from the package root instead (see [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md)). Each package also ships an ES module entry for `import`, with its own types, next to the CommonJS entry for `require`. The ES module entry re-exports the CommonJS build, so an app that uses both gets the same classes and singletons (#246).
- 85d12f9: Add `ctx.reply()`, which answers a request at its return address (#331):

  - Every message sent by a bus that receives messages carries a return address in the new `replyTo` attribute: its transport's new optional `returnAddress`, or its `endpointName` without one. Send-only buses, schedulers (`asScheduler()`) and transports with neither don't set one, since nothing reads their queue. `send()` and `publish()` take a `replyTo` to send replies elsewhere, or `replyTo: undefined` to leave it out.
  - `HandlerContext.reply(message, attributes?)` sends a command or event straight to the queue at the return address of the message being handled. The reply isn't delivered through a subscription, so no other service receives it. The requester still needs a handler for it, and its transport still subscribes its queue to the types it handles, as for any message. It carries the correlation id and sticky attributes of the request as they arrived, so a reply from a workflow handler carries the requester's `workflowId` rather than its own, and the requesting workflow's default mapping finds it. Like a send, it runs the outgoing middleware (with `kind: 'reply'` and a `destination`), is buffered in the handler's outbox, and is dropped if the handler fails. When the message has no return address, handling it fails with `ReturnAddressMissing`. `reply()` throws `ReplyOutsideHandlingContext` outside the handling of that message (including from a kept context while another message is handled, or a timer after its handler resolved), and `TransportReplyNotSupported` when the transport can't send to an address. Replies can't be delayed: `deliverAfter` or `deliverAt` throws `DelayedReplyNotSupported`. A delayed `send()` or `publish()` keeps the return address it was stamped with.
  - `Transport` has an optional `sendToAddress(address, message, attributes, sendOptions)`, which throws `EndpointNotFound` when there's no queue at the address. `InMemoryQueue` sends to its own queue (and throws `EndpointNotFound` for any other). The RabbitMQ transport sends through the default exchange with the queue name as the routing key, and carries the return address in the AMQP `replyTo` property. The SQS transport stamps its queue URL as its `returnAddress`, so a replier in another account or region reaches it, and sends with `SendMessage` in the same SNS envelope a subscribed queue receives, through a client for the queue's region when it's another region. It carries the return address in a `replyTo` SNS message attribute, which is a reserved header name, and `@node-ts/bus-sqs-lambda` reads it from records too.
  - `defaultRecoverability()` dead-letters `DelayedReplyNotSupported`, `ReturnAddressMissing`, `ReturnAddressInvalid`, `TransportReplyNotSupported` and `EndpointNotFound` on the first failure (`ALWAYS_UNRECOVERABLE`), since retrying can never succeed and would rerun the handler's side effects.
  - `transportTests` checks that a transport implements `sendToAddress`, that a message sent to its own return address arrives without a subscription, and that a reply reaches the requester with its correlation id and sticky attributes.

  **Breaking:**

  - Received attributes now include `replyTo`, so tests that compare them with `toEqual` need it.
  - The RabbitMQ transport sets the AMQP `replyTo` property on every message from a bus that receives messages. A consumer that isn't on @node-ts/bus and answers messages that have one, such as a listener that returns a value, now sends its answer to the bus' queue.
  - `transportTests` fails for a transport without `sendToAddress()`.

  See `MIGRATING.md`.

- bd3b51e: Handlers get a `HandlerContext` as their third argument (`handlerFor(Msg, (message, attributes, ctx) => ...)`, `Handler.handle(message, attributes, ctx)`), and class workflow handlers as their fourth (`(message, state, attributes, ctx)`). It's bound to the bus that received the message and has `send`, `publish`, `failMessage`, `returnMessage` and `correlationId`, so handlers no longer need to capture the bus or have it injected. Its sends go through the handler's outbox like `bus.send` and carry the message's correlation and sticky attributes, including the workflow id. `HandlerContext` and the new `BusSender` interface (which `BusInstance` implements) are exported. Unit test a handler with the fake that `handlerContext()` or `workflowContext()` makes: `HandlerContext` can gain members in a minor version, which those fakes will have and an object of your own won't. `handlerFor` keeps the handler's own type, so a function handler can be called directly in tests (#298).

  **Breaking:** `FunctionHandler`, `Handler.handle` and `CustomHandler.handle` now declare the context parameter, so code that calls one of these types directly, such as a test, must pass a context. Handlers that declare fewer parameters still compile unchanged.

- 90300b7: Errors explain themselves, `handlerFor` types attributes, and the host can own shutdown (#300):

  - `HandlerDispatchRejected` lists each handler's error in its message and sets `cause`. `ClassHandlerNotResolved` and `ContainerNotRegistered` name the class handler, and the inner errors are labelled with their class. The workflow registry throws `WorkflowRegisteredAfterInitialization`, `WorkflowNameAlreadyRegistered` and `WorkflowStateNotProvided`, each with a `help` field, instead of plain `Error`s.
  - `handlerFor<TMessage, TAttributes>` types the attributes a function handler reads, as `Handler<TMessage, TAttributes>` already does for class handlers. Handlers may return any value, so `handlerFor(PlaceOrder, async order => repository.save(order))` compiles.
  - Class handlers whose constructor takes no arguments no longer need a container: they're constructed with `new`, as class workflows already were. `ContainerNotRegistered` now names the class and is thrown by `build()` for a class handler or class workflow with constructor arguments and no container.
  - `messageAttributes()` in `@node-ts/bus-messages` builds `MessageAttributes` with empty `attributes` and `stickyAttributes`, for tests that call handlers directly.

  **Breaking:** `withAdditionalInterruptSignal(...signals)` is replaced by `withInterruptSignals(signals)`, which replaces the default `SIGINT` and `SIGTERM` instead of adding to them; pass `[]` to listen for none. `ContainerNotRegistered` is no longer thrown for class handlers with no constructor arguments. `ClassHandlerNotResolved` and `ContainerNotRegistered` take the class name as their first constructor argument. `handlerFor`'s handler type parameter moves from second to third. See `MIGRATING.md`.

- 8a7c3f3: Make the in-memory defaults behave like the production adapters (#276):

  - `InMemoryQueue` wakes waiting reads as soon as a message arrives instead of waiting for the read timeout, discards messages it has no handler for, and clears its retry timers on `dispose()`.
  - `InMemoryPersistence` now enforces the workflow state `$version` check and throws the new `WorkflowStateVersionConflict` on a stale write, as the Postgres and MongoDB adapters now do too. Saved state reports `$version` 1 or higher, and concurrent writes to the same workflow are retried instead of the last write winning.

- e888788: Add an inbox to `withOutbox()` (#261), so a message is handled once by each endpoint however many times it's delivered. The first step in each received message's transaction, before any handler or handler middleware runs, records its `messageId` with the transport's `endpointName`. If the endpoint has already handled the message, its handlers are skipped and it's deleted. A copy being handled at the same time waits for the other's transaction to end, and is skipped if that's committed. The record is rolled back with a message that fails, so its retry, or a replay from the dead letter queue, is handled. A message without a `messageId` is handled as before. Records are kept for 7 days: every started bus with `withOutbox()` that dispatches stored messages, and every scheduler, removes older ones about once an hour, in batches, on a timer of its own so sending isn't held up. `failMessage()` or `returnMessage()` called from incoming middleware after `next()`, once the transaction is committed, logs a warning, since the retry or replay is then skipped.

  - `PersistenceTransaction` has a new `recordIncomingMessage(endpoint, messageId)`, which returns `false` for a message the endpoint has already handled, and `Persistence` a new optional `removeIncomingMessagesBefore(date, limit)`, which removes a batch and returns how many it removed. `withOutbox()` needs both, so `build()` throws `OutboxNotSupported` for a persistence without `removeIncomingMessagesBefore()`. `InMemoryPersistence` implements them.
  - `PostgresPersistence` begins its transactions with `begin isolation level read committed`, whatever the database's default, so a copy waiting on the inbox sees the other copy's commit rather than failing with a serialization error. It implements the inbox with an `inbox` table in the configured schema, keyed by `(endpoint, message_id)` with an index on `processed_at`. The table is always provisioned by `provision()` and listed in its plan, `initialize()` throws `ResourcesNotProvisioned` when it's missing, and the runtime grants include `SELECT, INSERT, DELETE` on it.
  - `@node-ts/bus-test` adds `inboxTests(persistence)`, which checks a persistence keeps the inbox's guarantees.

- fda2f74: Every bus is now isolated from other buses in the same process (#299).

  - **Breaking:** a bus used inside another bus' handler no longer inherits the `correlationId` and sticky attributes of the message being handled, and its `failMessage()` and `returnMessage()` throw `FailMessageOutsideHandlingContext` / `ReturnMessageOutsideHandlingContext` instead of acting on the other bus' message through its own transport. Each bus has its own handling and lifecycle context, and `messageHandlingContext` is no longer exported: use `bus.getHandlingContext()` to read the message a bus is handling.
  - **Breaking:** a transport instance can only be used by one bus, since it holds one queue and one connection. `build()` throws the new `TransportAlreadyInUse` for a transport another bus uses.
  - **Breaking:** serializers and persistence can be shared by several buses. `Serializer.deserialize` and `toClass` take the bus' message types as an optional last argument, and `JsonSerializer` holds no state. Persistence adapters store and return plain JSON values, and the bus restores workflow state with its own serializer and message types, so `@node-ts/bus-postgres` and `@node-ts/bus-mongodb` no longer use `coreDependencies.serializer`. A shared persistence is disposed when the last bus that uses it is disposed.
  - **Breaking:** `defaultLoggerFactory` is replaced by `createDefaultLoggerFactory()`, so each bus has its own logger cache.
  - Generated message types are given to each bus with `Bus.configure().withMessageTypes(...messageTypes)`, which takes the `messageTypes` export of one or more generated files and can be called more than once. `mergeMessageTypes()` merges several the way the bus does.
  - `@node-ts/bus-test` exports its fixtures' generated `messageTypes`, which its suites pass to their buses.

- a35e050: **Breaking:** no log at any level holds a message's body, attributes, sticky attributes, return address or raw broker message, or a workflow's state (#444). Logs have the message's name, its id, how many attempts failed and the error instead. Update anything that reads those logs.

  - A message that isn't JSON, or is JSON but not an object, fails with the new `ReceivedMessageInvalid`, which doesn't quote it as the `SyntaxError` before it did. A body of `null` is dead-lettered on every transport.
  - Postgres' errors no longer hold what it quoted from a message or workflow state that it couldn't store, such as a row that a constraint of yours refuses. They still name the constraint and table.
  - `transportTests` and `workflowStateRoundTripTests` in `@node-ts/bus-test` check what your adapter logs.

- d364118: Keep messages that have no handler, so a rolling deployment doesn't lose a new message that an old instance reads first (#371).

  **Breaking:** a message the bus has no handler for is no longer deleted. It fails with a new `HandlerNotRegistered` error, so the recoverability policy retries it, for about 41 minutes by default, then moves it to the dead letter queue. This includes messages without a `$name` that no custom handler matches, replies the requester doesn't handle, and records in a Lambda batch, which now fail. A queue that's still subscribed to messages the service no longer handles will start to fill its dead letter queue: `MIGRATING.md` says how to find and remove those subscriptions before you upgrade. A workflow's `when` handler that matches no instance still deletes the message.

  `withUnhandledMessages({ discard })` deletes them instead: `true` for all of them, or a function that picks which, such as by `$name`, which may be missing. Anything else throws `UnhandledMessagesOptionsInvalid`. The bus logs a warning the first time it deletes a message of each name, for up to 1,000 names.

  The bus logs one warning for each message name with no handler, instead of an error for each message, and another every 100 attempts at a message that a policy keeps retrying. `InMemoryQueue` still drops messages with no handler, now including replies, which it warns about.

  A message named after a property every object has, such as `constructor` or `toString`, is now treated as one with no handler, rather than failing with a `TypeError`.

  **Breaking:** `transportTests` in `@node-ts/bus-test` checks that a message with no handler is retried and then dead-lettered.

- 2b03414: `BusSqsLambdaReceiver` no longer has successful records handled again when another record in the batch fails (#395). Without `reportBatchItemFailures`, it deletes the records that were handled from the transport's queue before it fails the invocation, so only the failed ones are delivered again. A delete that fails is logged and doesn't hide the handler's error. On a FIFO queue, handled records that follow a failed one in the same message group are kept, so the group is still handled again in order.

  `Receiver.toReceiveResult(failures, batch)` is also given a `ReceivedBatch` with the `handled` messages and `deleteMessages(messages)`, for receivers whose host retries the whole batch. It only deletes handled messages: any other is logged and kept.

- 7e23496: Give every message a `messageId` and `sentAt`, and transports an `endpointName` (#322):

  - `MessageAttributes` has optional `messageId` and `sentAt` (ISO 8601) fields, also accepted by `messageAttributes()`. The bus sets a new UUID and the current time on every message it sends, unless the caller passes them to `send` or `publish`. Unlike `correlationId`, they aren't copied from the message being handled.
  - The SQS transport carries them as top-level SNS message attributes, so they also reach `@node-ts/bus-sqs-lambda`. The RabbitMQ transport uses the bus `messageId` as the AMQP `messageId` property, and carries `sentAt` in a header. Both keep them across retries and in the dead letter queue, as `InMemoryQueue` does.
  - **Breaking:** `Transport` has a required readonly `endpointName`, the name of the queue the bus receives from. `SqsTransport` returns `queueName` or the name from `queueArn`, `RabbitMqTransport` returns `queueName`, and `InMemoryQueue` takes a new `endpointName` option that defaults to `in-memory`. Custom transports must add it.
  - **Breaking:** `transportTests` checks that a transport keeps `messageId` and `sentAt` on every retry and in the dead letter queue, so `readAllFromDeadLetterQueue` must return them.

- 7a9a212: Messages and workflow state can now use `Date`, `Map`, `Set`, `bigint` and class instances at any depth, without decorators (#294).

  - **New `@node-ts/bus-cli` package** with a `bus` command. `bus generate-message-types` reads your message classes with your project's own TypeScript, or with the TypeScript 6 it depends on when yours is version 7, which has no compiler API, and writes a plain `.ts` file mapping each `$name` to how its fields are restored, with every type keyed by its package, module and name. It compiles with any toolchain, fails with a list of problems on types it can't restore, reports other type errors as warnings, and has `--check` for CI and `--watch`.
  - **The generated file exports its types as `messageTypes`**, which you pass to the bus with `Bus.configure().withMessageTypes()` (#299): re-export it from a message library's entry, and pass the types of every library a service handles. A `$name` or type key defined differently in two of them throws `MessageTypesConflict`, and once a bus is given message types, `initialize()` throws `MessageTypesMissing` if a handled message or a workflow state has no entry.
  - Messages stay plain JSON with nothing added: Maps are written as objects, Sets as arrays and bigints as strings, so they're no longer written as `{}` or throw. Reading never throws on a payload: values that don't match their type are left as parsed, and very deep payloads are restored down to 500 levels.
  - **Breaking:** `@node-ts/bus-class-serializer` is removed, along with every use of `class-transformer` and `reflect-metadata`. Remove `withSerializer(new ClassSerializer())` and the `@Type` decorators, and generate the message types instead. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md).
  - **Breaking:** `JsonSerializer` creates received messages and workflow state from their class' prototype without running the constructor, so field initializers no longer fill in fields missing from the payload.
  - **Breaking:** `@node-ts/bus-test`'s fixtures no longer use decorators, and its suites pass the fixtures' generated message types to their buses instead of using `ClassSerializer`.

- b78d2aa: Add `withMiddleware()`, which takes `BusMiddleware` with three stages: `incoming` wraps the handling of each received message, `handler` wraps each handler and workflow handler inside its outbox, and `outgoing` wraps each `send()` and `publish()`, where it can change the attributes and set native transport `headers` (#263). `Transport.send` and `publish` take an optional `TransportSendOptions` with those headers: the RabbitMQ transport writes them as AMQP headers, which survive retries, and the SQS transport as SNS message attributes under their own names. Both reject a name they or the broker use with `TransportHeaderReserved`, through the new optional `Transport.assertSendable()`, which the bus calls before buffering or sending a message, so the `send()` or `publish()` itself rejects. The in-memory queue keeps headers on its raw message.

  **Breaking:** the lifecycle emitters on `BusInstance` (`beforeSend`, `beforePublish`, `afterSend`, `afterPublish`, `afterReceive`, `beforeDispatch`, `afterDispatch` and `onError`) and their payload types, `withMessageReadMiddleware()`, `MiddlewareDispatcher` and `TypedEmitter` are removed, and `Middleware` and `Next` are now async. Move hooks and read middleware to `withMiddleware()`, as described in `MIGRATING.md`. An incoming middleware that doesn't call `next()` now has its message deleted, where read middleware left it in flight until the transport redelivered it.

- 93e150d: `MongodbPersistence` supports the transactional outbox and its inbox (#323), on a replica set or a sharded cluster.

  - `beginTransaction()` handles each message in a transaction in a `ClientSession`, which reads one snapshot and is committed with majority write concern, retrying a commit whose result is unknown as `withTransaction()` does. It's started on the server before any handler runs, so the handlers of a message can use the session at once. Workflow state, outgoing messages and the inbox record are written in it. A commit of a transaction MongoDB had already aborted, because an operation in it failed (even one a handler caught), it conflicted with another transaction, it ran longer than `transactionLifetimeLimitSeconds` or the replica set failed over, throws `TransactionRolledBack` with the reason `aborted-by-database`, so the message is retried. Load-balanced mode isn't supported with `withOutbox()`.
  - `mongoSession(ctx)` returns the session, so handlers write their own data in the transaction with `{ session: mongoSession(ctx) }`. It throws `TransactionNotActive` outside a unit of work, or once the transaction has ended. `mongoTestSession(session)` puts a fake session on a test context.
  - The inbox is an `inbox` collection with a unique index on `{ endpoint, messageId }` and a TTL index on `processedAt` that removes records after the inbox's 7-day retention. MongoDB fails a write that conflicts with another open transaction rather than waiting, so a copy of a message being handled starts its transaction again until the first copy's ends, then is skipped if it was committed. `removeIncomingMessagesBefore()` still removes a batch, catching records the TTL monitor hasn't removed yet.
  - `provision()` creates the `inbox` collection and its indexes, its runtime privileges include `find`, `insert`, `update`, `remove` and `listIndexes` on it, and `initialize()` throws `ResourcesNotProvisioned` until it exists with its `unique` and TTL options, so run `bus provision` before starting a service.
  - A bus configured with `withOutbox()` throws `ReplicaSetRequired` from `initialize()` when the server is standalone, since MongoDB only runs transactions on a replica set.
  - bus-core: `PersistenceInitializationOptions` has a new `outbox` flag, set when the bus is configured with `withOutbox()`, so a persistence can check at startup that it can run transactions. `INBOX_RETENTION_MS` is exported, so a persistence can expire inbox records itself.

- c1b949a: Add `@node-ts/bus-nestjs`, a NestJS module for the bus (#268), for NestJS 11 and 12.

  - `BusModule.forRoot({ configure })` and `BusModule.forRootAsync({ imports, inject, useFactory })` register a bus, configured by a factory that's given a `BusConfiguration` (logging through Nest's `Logger`, with no interrupt signals) and returns it with the transport, persistence and message types. The bus is injected as `BusInstance`; named buses with `@InjectBus(name)` and `getBusToken(name)`.
  - Class handlers and workflows are providers of your modules, registered with the bus by `@BusHandler()` and `@BusWorkflow()` or by listing them in `BusModule.forFeature()`, and resolved from Nest's container for each message by `nestContainer(moduleRef)`. Function handlers and `defineWorkflow()` workflows are registered with `BusModule.forFeatureAsync()`, given the providers they close over. Request-scoped providers get a request scope per delivery of a message, so a retry gets new ones (#353), with the message and its attributes as Nest's `REQUEST` (`BusRequest`).
  - The bus is built when the application initializes, and initialized and started when it bootstraps (or by the application, with `lifecycle: 'manual'`); if that fails, it's disposed. Since `BusModule` is global, Nest stops it after the `onModuleDestroy` of every module that isn't global, and disposes it after their `onApplicationShutdown`, so release what handlers use in `beforeApplicationShutdown` or `onApplicationShutdown`. Startup fails with `BusClassNotProvided`, `BusNotRegistered`, `BusAlreadyRegistered`, `BusFeatureNotStatic` or `BusCoreVersionNotSupported`, naming the fix.
  - For a message or workflow state with a field JSON can't restore, such as a `Date`, set `generatedTypes: true` on `@BusHandler()`, `@BusWorkflow()`, `forFeature()` or `forFeatureAsync()`, which don't compile otherwise. The application then fails to start with `MessageTypesMissing` if the bus isn't given generated message types (#376).
  - `createBusForProvisioning(AppModule)` returns the application's bus, built but not initialized, for `bus provision`.

  `bus provision` in `@node-ts/bus-cli` also accepts a module that exports a built, uninitialized bus, or a function that returns one, and exits once it has printed its report, even if the module left handles open. `BusInstance.canStart` in `@node-ts/bus-core` says whether `start()` can be called: false for a send-only bus or one with a `Receiver`.

- 38f56bf: A bus only needs generated message types, from `withMessageTypes()` and `@node-ts/bus-cli`, if its messages or workflow state have fields JSON can't restore. Strings, numbers, booleans, and objects and arrays of them don't need any (#376).

  - Without `withMessageTypes()`, the compiler rejects the messages and state that need message types. In plain JavaScript nothing is checked, so Dates arrive as ISO strings.
  - Once `withMessageTypes()` is called, even with no arguments, every handled message and workflow state needs an entry, or `initialize()` throws `MessageTypesMissing`.
  - A bus without message types logs a warning, once for each message or state, when it sends a message it also handles, or saves workflow state, with a value JSON can't restore that the compiler couldn't see, such as a `Date` in a field typed `any`. It names the message's field, but no keys inside it, which can be data.

- 339f924: Add `dispatched` to the outgoing middleware context, for sends, publishes and replies: a promise that resolves once the message reaches the transport, which for a message sent from a handler is when its outbox is flushed after the handler resolves, and for a message sent with `deliverAfter` or `deliverAt` is once it's stored. It rejects with the transport's error if sending fails, or with the new `OutgoingMessageDropped` (with an `OutgoingMessageDropReason`) if the message is never sent, because a middleware didn't call `next()`, the send was rejected before the transport (a middleware threw or a header was reserved, kept as the drop's `cause`), the handler failed or called `failMessage()` or `returnMessage()`, or another message in the outbox failed to send first. A delayed message rejects with the persistence's error if storing it fails, and as `duplicate` when the persistence skips it because a message with the same `messageId` is already stored. A rejection nothing observes is ignored. The send and publish contexts also get `dueAt`, when a message sent with `deliverAfter` or `deliverAt` is due. Incoming and handler middleware get `requestedSettlement()`, which returns `RequestedSettlement.Failed` or `RequestedSettlement.Returned` once `failMessage()` or `returnMessage()` has been called for the message, so middleware can tell such an attempt from a successful one after `await next()`. A message buffered in a handler's outbox is sent in the async context its outgoing middleware called `next()` in, so a tracing span started around `next()` is active for the transport call. When a message in an outbox fails to send, the bus waits for the outbox's other sends to finish before the handler fails.
- 33e17df: **Breaking:** `BusInstance`'s constructor is private, so new bus options no longer change a public signature (#390). Get a bus from `Bus.configure()...build()`. `BusInstance` is still exported as a type, for `instanceof`, and as an injection token in NestJS and inversify 6 and 7. tsyringe, typedi and inversify 8 no longer type check it as a token: for tsyringe, cast it with `BusInstance as unknown as InjectionToken<BusInstance>` (for inversify 8, `ServiceIdentifier<BusInstance>`), and for typedi, use a string token. Replace `InstanceType<typeof BusInstance>` with `BusInstance`.
- fe2c93b: Add `bus prune`, which finds the subscriptions and bindings of a service's own queue to the topics or exchanges of messages it no longer handles, and with `--apply`, removes them (#283).

  - `@node-ts/bus-cli`: `bus prune <module> [--export <name>] [--apply] [--allow-empty] [--allow-custom-handlers] [--keep <name>] [--allow-missing] [--check] [--json]` loads the bus like `bus provision`. It only reports unless given `--apply`, prints what it finds before removing it, removes only what it printed, and exits with `3` under `--check` when something would be removed. If anything can't be removed, it reports what was removed and what failed, then exits with `1`. The JSON report is the exported `PruneReport` (`formatVersion: 1`). Run it after a rollout; to roll back, run `bus provision` with the old version.
  - `@node-ts/bus-core`: `bus.prune({ apply, only, keep, allowEmpty, allowCustomHandlersWithoutTopic, allowMissing })` calls the new optional `Transport.prune(options)`, which takes `TransportPruneOptions` and returns a `PruningPlan` (`{ adapter, resources, removed, failed, notFound }`). `only` limits removal to an approved list, and `keep` names topics or exchanges to leave, since a subscription or binding made by hand with default settings can't be told apart from the bus' own. It throws `PruneResourcesMissing`, removing nothing, when the queue isn't subscribed or bound to everything in `keep` or, unless `allowMissing` is set, everything the bus handles, so run it with the service's version and exact environment. It throws `PruneRefused` for a send-only bus or a scheduler, a bus that handles no message unless `allowEmpty` is set, and a bus with a custom handler that has no `topicIdentifier` unless `allowCustomHandlersWithoutTopic` is set, and `PruneIncomplete`, with what was removed and what failed, when anything couldn't be removed.
  - `@node-ts/bus-sqs`: `SqsTransport.prune()` lists the queue's subscriptions with `ListSubscriptions` and unsubscribes those to topics the bus no longer handles, leaving any with raw message delivery, a filter policy, a redrive policy or a subscription role, or to a topic outside the accounts and regions of the bus' own topics. It needs `sns:ListSubscriptions` on `*`, `sns:GetSubscriptionAttributes`, `sns:Unsubscribe` and, for topics in other accounts, `sns:ListSubscriptionsByTopic`.
  - `@node-ts/bus-rabbitmq`: `RabbitMqTransport.prune()` lists the queue's bindings through the management API at the new `managementUrl` option and unbinds those from fanout exchanges the bus no longer handles. It needs a user with the management tag and access to the vhost, plus `write` on the queue and `read` on the exchanges.

  Nothing ever deletes a topic, exchange or queue, or touches another service's queue.

- 8a7c3f3: `Receiver` gains an optional `toReceiveResult(failures, batch)` hook. When a receiver implements it, `bus.receive()` handles every message in the batch, passes the failed ones to the hook and returns its result. With a receiver configured, a message returned with `bus.returnMessage()` now fails with the new `ReceivedMessageReturnedToQueue` error so the host doesn't delete it (#278).
- 5e28d0d: Add a configurable recoverability policy and failure metadata on dead-lettered messages (#262):

  - `withRecoverability(policy)` sets a plain function of the failure (`error`, `message`, `attributes`, `failedAttempts`) that returns `retry(delay)` or `deadLetter()`. `defaultRecoverability({ maxAttempts = 10, delay = exponentialBackoff(), unrecoverable = [] })` builds the default, with the same exponential delays as before. A message that fails with an `unrecoverable` error, found anywhere in the handler errors with `causedBy()`, is dead-lettered on its first failure.
  - Every dead-lettered message carries a `bus-failure` header with its error's name, message and stack (truncated), `failedAttempts`, `endpoint`, `messageId` and `failedAt`. Read it with `fromFailureHeader()`. RabbitMQ writes it as an AMQP header, SQS as an SQS message attribute, and `InMemoryQueue` in the raw message's headers. Transports reserve the name, and also add it to messages they dead-letter because they can't be parsed.
  - The bus settles each message exactly once, after handling finishes. `failMessage()` now dead-letters the message once handling finishes and is never retried, even if the handler then throws: on RabbitMQ, failing a message and then throwing used to dead-letter a copy and retry it as well, on every attempt. `returnMessage()` followed by a throw no longer returns the message twice. **Breaking:** a handler that calls `failMessage()` or `returnMessage()` now has its sends dropped and, in a workflow, its state changes not saved, even if it then resolves, as when it throws. The outgoing middleware rejects a `bus-failure` header on every transport, and a policy that returns anything but `retry()` with a finite delay or `deadLetter()` dead-letters the message. `retry()` clamps its delay between 0 and `MAX_RETRY_DELAY`.
  - `BusSqsLambdaReceiver`, and any receiver, applies the policy: a retried record's visibility is set to the policy's delay and it's reported to Lambda as failed, and a dead-lettered record is moved to the dead letter queue and reported as handled. `TransportMessage.failedAttempts` comes from the record's receive count.
  - The SQS transport's `maxReceiveCount` default is raised from 10 to 15, so the queue's redrive policy is only a backstop for messages that crash the process. Queues created with the old default are updated when they're provisioned.
  - The RabbitMQ transport leaves its `failedAttempts` header off dead-lettered messages, so a message moved back with a shovel gets all its attempts again.
  - `transportTests` checks that `failedAttempts` counts up, that a message is dead-lettered at the policy's `maxAttempts`, that an unrecoverable error is dead-lettered on its first failure, and that every dead-lettered message has its `bus-failure` metadata.

  **Breaking:** `withRetryStrategy()`, `RetryStrategy`, `DefaultRetryStrategy` and `CoreDependencies.retryStrategy` are removed; use `withRecoverability()`. The `maxRetries` option of `RabbitMqTransport` and `InMemoryQueue` is removed; use `defaultRecoverability({ maxAttempts })`. The `Transport` contract changes: `TransportMessage` has a required `failedAttempts`, `returnMessage(message, delay)` takes the delay from the bus and never dead-letters, and `fail(message, failure)` takes the failure metadata and must remove the message from the service queue, since the bus no longer deletes it afterwards. `readAllFromDeadLetterQueue` in `transportTests` must return each message's `failure`.

- 7c0c781: **Breaking:** `bus.send()` and `bus.publish()` reject with `InvalidOperation` until `initialize()` has resolved, and once the bus is disposed, on every transport (#447). So does `bus.receive()`. Before, the in-memory queue dropped the message, and RabbitMQ threw `TypeError: Cannot read properties of undefined (reading 'publish')`. `transportConnectionTests` checks it.
- 9e5e621: Refuse a message the broker would never accept before it's stored or sent (#409). A handler's messages copy the sticky attributes and correlation id of the request, which its sender chose. If the broker can't hold them, only the message being handled fails, rather than every attempt at sending what was stored.

  - `send()` and `publish()` reject with the new `MessageNotSendable`, which names the message, the attribute and the fix. In a handler, `send()`, `publish()` and `ctx.reply()` don't reject with it. The message being handled fails with it once the handlers finish, and the recoverability policy retries and dead-letters it. `bus.transaction()` rejects with it once its work finishes, and rolls back.
  - Middleware can do other work between calling `next()` and awaiting it without a rejection ending the process. If it never awaits `next()`, the bus does, so an error still fails the message or the send.
  - In a handler, `ctx.reply()` to a missing or invalid return address does the same with `ReturnAddressMissing` and `ReturnAddressInvalid`, rather than rejecting. Whoever sent the request chose the address, and a rejection that nothing awaits ends the process.
  - `Transport` has a new optional `assertSendable({ message, attributes, headers, destination })`, where a transport throws `MessageNotSendable`, or `TransportHeaderReserved` for a reserved header.
  - The SQS transport checks the names, values and size that SNS allows, RabbitMQ the size of the headers and properties, and Azure Service Bus the types and size of the properties. `AzureServiceBusMessageTooLarge` is a `MessageNotSendable`. `PostgresPersistence` and `PostgresTransport` refuse text that Postgres can't store: a NUL character, or half of a surrogate pair (#444).
  - A stored message that fails with `MessageNotSendable` when it's sent is kept and tried again later, and doesn't pause the sending of others.
  - `transportTests` takes optional `attributeLimits`: sticky attributes the transport must accept and refuse, on replies too.

  **Breaking:** the SQS transport refuses messages over 256 KiB with their attributes, which is what SNS accepts by default. If you've raised the `MaximumMessageSize` of your topics, set the new `maxMessageSize` option to match.

- ff89dd9: **Breaking:** handlers and concurrency values the bus can't use, and messages its handlers would never receive, now throw an error that names them and the fix (#375):

  - `withHandler()` and `withCustomHandler()` throw the new `HandlerNotRecognized` for anything that's neither a function handler nor a class with a `handle` method, without constructing it. A class whose `handle` is a property holding an arrow function was skipped, or failed every message when it was declared with `handlerFor`. Handlers registered through `@node-ts/bus-nestjs` are checked the same way.
  - `withConcurrency()` throws the new `ConcurrencyInvalid` for anything but a positive integer. `NaN`, such as from `Number(process.env.UNSET)`, started a bus that never read a message. Numeric strings and fractions used to work, and now throw too.
  - `send()`, `publish()` and `ctx.reply()` throw the new `MessageNameMismatch` for a message whose class has a static `NAME` that isn't its `$name`, since handlers are subscribed to `NAME` and would never receive it. The contexts from `handlerContext()` and `workflowContext()` do too. `defaultRecoverability()` dead-letters a message whose handler sends one on its first failure, so it's kept.

  See `MIGRATING.md`.

- 38f56bf: **Breaking:** without message types, `withHandler()`, `withCustomHandler()` and `withWorkflow()` no longer compile for a message or workflow state with a field JSON can't restore, such as a `Date`, `Map`, `Set`, `bigint` or class instance with methods. The error names each field and the fix.

  - Call `withMessageTypes()` first, and register handlers and workflows on what it returns, a `BusConfigurationWithMessageTypes`, which accepts any message. `withHandler(handler).withMessageTypes(messageTypes)` doesn't compile for such a message.
  - A plain function, or a handler whose type was widened, is reported with an error of its own, which names `handlerFor()`.
  - Declare names as `static readonly NAME` with `readonly $name = X.NAME`, so that TypeScript keeps messages apart in a list of handlers, as the docs now do.
  - Handlers of different messages, class handlers and function handlers can now be passed in one `withHandler()` call.
  - The type of a workflow made with `defineWorkflow` has the messages it handles, so a library that exports workflows and emits declaration files must export those messages too.

  See `MIGRATING.md` for the few other registrations that need a change. (#376)

- 031105a: **Breaking:** `PostgresPersistence` and `MongodbPersistence` refuse a workflow state that would be stored in one of the bus' own tables or collections, such as one named `inbox` or `Inbox` (#461). On MongoDB only its first instance was saved, and on Postgres provisioning failed with an error that didn't say why. `provision()`, including a dry run, and `initialize()` now throw the new `WorkflowStateNameReserved`, before anything is created or connected. The names of the tables of `PostgresTransport` are reserved too, whichever transport the bus uses. Names such as `my-app/inbox` aren't affected. See `MIGRATING.md` for the names, and what to do with state that 1.x stored under one.
- 8362a5d: More of the public API is now exported from the package root, so it doesn't need a deep import:

  - bus-core: the default in-memory transport, `InMemoryQueue`, with `InMemoryMessage`, `InMemoryQueueConfiguration` and `DefaultInMemoryQueueConfiguration`.
  - bus-core: the errors it throws to callers, so they can be caught with `instanceof`: `BusAlreadyInitialized`, `InvalidBusState`, `InvalidOperation`, `PersistenceNotConfigured` and `WorkflowStateNotInitialized` (#246).

- 38f56bf: Add `withSentMessages()`, which lists the messages a bus sends, so `bus provision` creates their topics or exchanges and allows the service to send them without message types for them. It takes message classes and `defineCommand`/`defineEvent` definitions, on receiving and send-only buses.

  `bus provision` warns about a bus that has neither message types nor `withSentMessages()`, on a transport with a topic or exchange per message. Call it with no arguments if the bus sends nothing else. Such a transport sets the new optional `Transport.hasMessageTopics`, as the SQS, RabbitMQ and Azure Service Bus transports do. (#376)

- edf6634: `serializeError` is exported, for custom transports and persistence adapters to log errors with. It never throws, whatever the error contains, so logging one can't stop a message from being settled. The bus' own transports use it, so update them together with `@node-ts/bus-core` (#414).
- 437aa03: **Breaking:** two workflows can no longer share a state class, or have states with the same `$name` (#457). They found and changed each other's instances, and with `withOutbox()` neither finished when both handled a message. `provision()` and `initialize()` now throw `WorkflowNameAlreadyRegistered` for class workflows too, before anything is created or connected. The error names both workflows, with the messages they handle in case the class names were minified, and the `$name`. See `MIGRATING.md` for how to find them and what to do about running workflows.

  **Breaking:** the `$name` of a workflow state must be a field, such as `readonly $name = 'my-app/order-state'`, or set in the constructor. A getter, accessor or prototype property compiles, but isn't saved with the state, so messages didn't find its instances. `defineWorkflow()`, and `provision()` or `initialize()` for a class workflow, now throw the new `WorkflowStateNameNotField`, before any message is received.

  `MongodbPersistence` no longer finds the state of another workflow whose `$name` differs only in case or in removed characters, such as `@acme/orders` and `acme/orders`, which share a collection.

- bc380de: Only send replies from the SQS transport to SQS queues (#373). `ctx.reply()` sends to the `replyTo` of the request, which its sender sets, so a URL in it could otherwise have the bus send a signed request to any host.

  - The SQS transport accepts the name of a standard queue, a queue URL on an AWS host in any partition, and one on the endpoint its client sends requests to, such as LocalStack. It takes only the region, account and queue name from the address, and never connects to the address's own host.
  - The SQS transport keeps at most 10 clients for replies to queues in other regions, and destroys the one used longest ago when there are more.
  - A reply to any other address fails the message being handled with the new `ReturnAddressInvalid`, before the outgoing middleware runs and anything is sent or stored. `defaultRecoverability()` dead-letters it on the first failure.
  - `Transport` has a new optional `resolveReturnAddress(address)`, which checks a return address and returns the address to send to. That's the `destination` outgoing middleware sees and the transactional outbox stores.
  - A stored reply that fails with `ReturnAddressInvalid` when it's sent is kept and logged as an error, and doesn't pause the sending of other stored messages.

- a35e050: **Breaking:** `PostgresPersistence` and `MongodbPersistence` throw `WorkflowStateVersionConflict` from `@node-ts/bus-core` for workflow state that was saved elsewhere since it was read, instead of a `WorkflowStateNotFound` of their own (#444). The message is retried as before, and the conflict is logged once. With `withOutbox()`, `MongodbPersistence` also throws it when another open transaction has saved the state, with the driver's error as its `cause`. `workflowStateRoundTripTests` checks that a persistence throws it.
- 68a4069: Replies that are stored to send later, by the transactional outbox, are sent separately from other stored messages (#402), so replies that can't be delivered, such as to a queue that doesn't exist or can't be reached, never pause or hold up messages sent with `deliverAfter` or `deliverAt`, or by the outbox. A stored reply that fails to send is kept and tried again each time its lease ends, up to 5 minutes apart, and doesn't pause other replies. Failures are logged as one warning a minute at most, with how many there were, or as one error a minute for replies to addresses the transport doesn't send to. After a transaction is committed, replies are sent once the other messages are sent and deleted from the store, so one that fails or hangs doesn't hold them back, or have them sent again if the process stops.

  A stored message of any kind that's sent after its 10 second timeout is deleted, rather than sent again each time its lease ends.

  - `Persistence.claimDueOutgoingMessages` takes `ClaimOutgoingMessagesOptions`, `{ limit, leaseMs, maxLeaseMs, replies, now }`. `replies` is `true` to claim only replies and `false` to claim only sends and publishes.
  - `PostgresPersistence` and `MongodbPersistence` provision an index for claiming each kind.
  - `scheduledMessageRoundTripTests` checks that each kind of message is claimed separately.

- 3e30f9b: Add test helpers for handlers and workflows, described in the new [Testing](https://node-ts.github.io/bus/guide/testing) guide (#265):

  - `handlerContext(overrides?)` makes a fake `HandlerContext` that records what a handler sends, publishes and replies with in `sent`, `published` and `replied`, each with the options it was given, such as `deliverAfter`, and a reply with its `destination`. It sets `messageFailed` or `messageReturned` when the handler calls `failMessage()` or `returnMessage()`. `sentOf(Type)`, `publishedOf(Type)` and `repliedOf(Type)` narrow the recorded messages to one type so their fields can be read. It checks what the bus checks: `send` and `publish` throw `InvalidDeliveryOptions` for a `deliverAfter` or `deliverAt` the bus would reject, and `reply` throws `DelayedReplyNotSupported` when given either, and `ReturnAddressMissing` when given `replyTo: undefined`. Replies go to `TEST_RETURN_ADDRESS` unless a `replyTo` is given. It works for function and class handlers.
  - `workflowContext()` records and checks the same way, takes its `correlationId` and return address from the `attributes` it's given, and also sets `completed` or `discarded` when a handler calls `complete()` or `discard()`.
  - `testWorkflow(workflow, options?)` runs a class workflow or one declared with `defineWorkflow` without a bus. `when(message, attributes?)` delivers a message to the scenario's instance and returns what the handler sent and the state as the bus would have saved it, with the bus' merge, complete, discard and mapping rules. `given(state)` starts from a saved state, and `advanceTime(ms)` moves the scenario's clock on and delivers the delayed messages the workflow sent itself, such as timeouts, with the correlation id and return address the bus would give them. It keeps a delivered message scheduled when its handler throws or returns it. It throws `MessageNotHandledByWorkflow` for a message the workflow doesn't handle, `WorkflowFactoryMissing` for a class workflow whose constructor takes arguments without a `createWorkflow` option, and `advanceTime()` throws `InvalidTimeAdvance` for a negative or non-finite time.
  - `InMemoryQueue.idle()` resolves once nothing is queued, being handled or waiting to be retried, so a test can await it instead of listening for its handlers. It rejects with `InMemoryQueueDisposed` if the queue is disposed with messages left in it.

  A bus no longer sleeps 500 ms after a read that comes back empty when the read itself waited that long, so a message sent to an idle bus over the in-memory queue or SQS, whose reads wait for a message, is handled straight away instead of up to 500 ms later.

- b72419b: Add a durable transactional outbox (#260). `Bus.configure().withOutbox()` handles each message in one transaction of the persistence, which every handler of the message shares: the workflow state they save, the data they write with the persistence's accessor and the messages they send are kept together, or not at all. The messages are stored in the outgoing messages table in the transaction, sent straight away once it's committed, and deleted once sent. One the transport fails to send, or takes more than 10 seconds to send, stays in the table and is sent by a started bus that uses the same persistence, as delayed messages are, so it's never lost and the message being handled isn't retried. A handler that fails, or calls `failMessage()` or `returnMessage()`, rolls the transaction back, so its retry doesn't repeat what the other handlers sent or start a second workflow instance. The transaction is always rolled back if it isn't committed, such as when a message can't be converted to store it. Delivery is at least once.

  - `OutgoingContext.dispatched` settles when the transaction is committed: resolved for every message kept, since a started bus sends it if it can't be sent straight away, or rejected with `OutgoingMessageDropped` as `duplicate`, or as `transaction-failed` (storing or committing failed) and `transaction-work-failed` (work given to `bus.transaction()` threw). `@node-ts/bus-opentelemetry` counts an outbox message as sent at the commit, and only delayed ones as scheduled.
  - `bus.transaction(async ctx => ...)` runs work outside a handler, such as in an HTTP API, in a transaction whose messages are sent once it's committed. Inside a handler it joins the handler's transaction, and if the work throws, the whole transaction is rolled back, even if the error is caught, and the message fails with the new `TransactionRolledBack`. It throws `OutboxNotEnabled` without `withOutbox()`.
  - `HandlerContext` has an optional `transaction`, the persistence's transaction typed `unknown`, which workflow handlers and handler middleware get too.
  - `Persistence` has an optional `beginTransaction()`, returning a `PersistenceTransaction`. `build()` throws `OutboxNotSupported` for `withOutbox()` with a persistence that doesn't implement it and the outgoing message methods. `InMemoryPersistence` implements it, holding a transaction's changes until it's committed, and throws the new `OutgoingMessageStoredConcurrently` from `commit()` when another transaction stored a message with the same id first, so the message is retried.
  - `PostgresPersistence` implements it on a client checked out of the pool, held until the transaction ends. `postgresTransaction(ctx)` returns the `query` of that client, so handlers write their own data in the transaction. Its `query` throws `TransactionNotActive` once the transaction has ended, and `TransactionNotActive` has a `reason`: no transaction, another persistence's, or ended. A commit that Postgres turns into a rollback, because a statement failed even though a handler caught the error, throws `TransactionRolledBack`, so the message is retried rather than deleted with none of its writes kept. `postgresTestTransaction(client)` wraps a fake client, so a handler that uses `postgresTransaction(ctx)` can be unit tested with a fake context.
  - Replies from `ctx.reply()` are stored too, as `OutgoingMessage`s of the new `kind` `reply` with the address they're sent to in the new `destination`, and a bus sends a stored reply with `Transport.sendToAddress`. A store must keep `destination`: `InMemoryPersistence` and `MongodbPersistence` do, and `PostgresPersistence` stores it in a nullable `destination` column of `outgoing_messages`. A stored reply returned without one fails to send with `OutgoingMessageDestinationMissing`, whose help says to delete it.
  - A bus with `withOutbox()` that never sends stored messages itself (send-only, a receiver or dispatching off) warns at `initialize()` when its persistence isn't durable or shared with another bus, since a message it fails to send would be lost.
  - `@node-ts/bus-test` adds `outboxTests(persistence)`, which checks a persistence keeps the outbox's guarantees, and `scheduledMessageRoundTripTests` checks a stored reply keeps its `destination` and a stored lease runs on the store's clock.

  **Breaking:** without `withOutbox()`, the handlers of a message now share one outbox in memory. The workflow state they save and the messages they send are held until they all resolve, and dropped if any of them fails. The workflow state is then saved, checking its version, before the messages are sent, so a state saved elsewhere since it was read fails the message. They used to be saved and sent as each handler resolved, so a retry after another handler failed sent the messages again, or skipped them when a workflow guarded on state it had already saved. When several workflows handle one message and one's state can't be saved after another's was, the messages of the workflow whose state was saved are still sent before the retry, so they're delivered at least once rather than lost; use `withOutbox()` when several workflows handle one message. A handler whose messages must go out whatever its siblings do needs a message of its own, and handler middleware no longer sees the state saved when `next()` resolves.

- aa7096b: Tell transports how long the bus waits for a stored message to be sent (#368). `TransportSendOptions` has a new optional `timeoutMs`, which the bus sets when it sends a message it has stored: one sent from a handler or `bus.transaction()` with `withOutbox()`, or one sent with `deliverAfter` or `deliverAt`. It sends such a message again if the send fails or takes longer, so a transport that holds messages back, such as while it reconnects, must reject within that time and not send the message afterwards, or it's sent twice. For any other message `timeoutMs` isn't set, and the transport should wait for as long as it takes.

  `outboxTests()` in `@node-ts/bus-test` checks that a message stored with a lease isn't claimed until the lease ends.

- bc50d05: Give transports and persistence adapters only what they need (#423).

  - A message whose retry the broker would always refuse is dead-lettered with the error of its handler, so its `bus-failure` header says why it failed.
  - `SqsTransport` puts the `messageId` of a message it can't parse in its `bus-failure` header.
  - `transportTests` checks that a message that can't be parsed is dead-lettered the first time it's read, that `initialize()` finds a missing topic or subscription, that a retry waits for its delay, and that a transport can be disposed twice. Opt out with `{ parsesMessages: false }` or `{ checksSubscriptions: false }`.
  - The [custom transport](https://node-ts.github.io/bus/transports/custom) example dead-letters messages it can't parse, and checks its subscriptions at startup.

  **Breaking:** this only affects custom adapters and code that calls an adapter's methods itself:

  - `Transport.initialize()`, `provision()` and `prune()` get `handledMessageNames` and `topicIdentifiers` instead of the `handlerRegistry`. `initialize()` also gets `isHandled(message)`.
  - `Transport.disconnect()` is removed. Transports close their connections in `dispose()`.
  - `Transport.returnMessage()` may throw `MessageNotSendable` when the broker would refuse the retry however often it's tried, and the bus then calls `fail()`.
  - `CoreDependencies` only has `loggerFactory` and `messageSerializer`, and `Persistence.prepare()` gets `PersistenceDependencies`, with only the `loggerFactory`.
  - `MessageSerializer` is an interface, instead of a class. Pass a plain object where you constructed one.
  - `Persistence.getWorkflowState()` gets one `WorkflowStateQuery`, `{ workflowStateType, field, value, includeCompleted }`. The bus runs each message's lookup.

  See MIGRATING.md.

- a35e050: **Breaking:** remove exports that nothing used, before 2.0 freezes them (#444): the `BusInitializeOptions` and `MessageName` types and `assertUnreachable()`. `SqsTransport.queueUrl` and `deadLetterQueueUrl` can only be read, and are `undefined` until the bus is initialized or provisioned. MIGRATING.md says what to use instead.

  `HandlerRegistry`, `HandlerRegistrations`, `HandlerResolver`, `DefaultHandlerRegistry`, `DefaultMessageSerializer`, `isClassHandler`, `isRecoverabilityAction` and `sleep` in `@node-ts/bus-core`, and `fromMessageAttributeMap`, `parseSnsEnvelope` and `toFailedAttempts` in `@node-ts/bus-sqs`, are marked `@internal`. They're for the `@node-ts` packages, and can change in a minor version.

- 710bd96: Messages that can't be read are no longer lost, and no longer fail the messages around them (#374).

  **Breaking:** `SqsTransport` moves a message without an SNS envelope, such as an S3 notification sent straight to the queue, to the dead letter queue instead of deleting it, so these messages can now build up there. Its body and attributes are unchanged, and its failure metadata has a `SnsEnvelopeMissing` error.

  **Breaking:** `BusSqsLambdaReceiver` reads each record of a batch on its own. One that can't be read fails with an `UnreadableSqsRecord` error, and the others are handled. It used to fail the whole batch before any record was handled. `receive()` no longer throws for such a record, so a receiver that wraps or extends it gets a message with a `readError` and a placeholder `domainMessage`.

  `TransportMessage` gains an optional `readError`, which any `Receiver` can set to fail only a message it can't read.

  `SqsTransport` can now dead-letter messages, unreadable or failed, that SQS rejected on every attempt: those from a FIFO queue, which keep their message group, and those that the failure metadata takes over a limit such as the maximum message size, which are sent without it.

- bc50d05: A workflow's `lookup` must give a string, number, bigint, boolean or Date, and finds the workflows whose field has the same value and type, on every persistence (#423).

  - A Date or bigint now finds the field it was saved in, which holds its ISO string or digits.
  - A message with any other type of value, such as an array or an object, finds no workflow. The bus logs a warning and ignores it for that workflow.

  **Breaking:**

  - The compiler checks that a `lookup` returns the type of the field it maps to. Convert it in the lookup if it doesn't, e.g. `String(message.orderNumber)`.
  - `PostgresPersistence` no longer finds a string by a number with the same digits, or the other way round.

  See MIGRATING.md.

- fb4ede6: A workflow message whose lookup returns no value (`undefined`, `null` or `''`) now finds no workflow instance on every persistence, as it already did with `InMemoryPersistence` (#336). `MongodbPersistence` used to hand it to every running instance whose mapped field was missing, null or empty, and `PostgresPersistence` to every one whose field was an empty string. The bus now checks for a value itself, before it asks the persistence, and `0` and `false` count as values, which `InMemoryPersistence` used to treat as missing.

### Patch Changes

- 8a7c3f3: Fix the bus lifecycle: `dispose()` while the bus is stopping now waits for the stop instead of throwing, a `stop()` straight after `start()` no longer leaves workers running, and SIGINT/SIGTERM listeners are removed on `dispose()` instead of leaking. `DefaultHandlerRegistry.reset()` now also clears custom handler resolvers (#274).
- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 97b5d6f: Drop the `uuid` dependency. Correlation, workflow and message ids now come from Node's built-in `crypto.randomUUID()`, which also produces v4 UUIDs (#247).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- 97b5d6f: Fix two unhandled promise rejections. Registering the same workflow twice with `withWorkflow` now throws straight away instead of rejecting in the background, and a failed `stop()` after SIGINT/SIGTERM is now logged as an error instead of being left unhandled (#247).
- e9b193a: A service no longer misses a `SIGTERM` or `SIGINT` that arrives just as `start()` is called (#465). It kept running and handling messages until it was killed, such as by Kubernetes after 30 seconds.
- 8a7c3f3: Fix outbox edge cases (#280): a message sent after its handler resolved is dispatched, with a warning, instead of being lost, and workflows no longer fail when the transport's raw message can't be cloned.
- ce2cba4: A workflow state can hold types that refer to themselves, directly, through an array, a second type or a generic, and many types that link to each other (#403). `startedBy()` and `when()` failed with `Type instantiation is excessively deep and possibly infinite` (TS2589) for these, and in class workflows too when a handler returned the recursive field or was annotated with `Partial<State>`.

  - A field whose type is a union, such as `{ type: 'all'; rules: Rule[] } | { type: 'equals'; expected: string }`, takes the fields of each of its types. They were reported as not in the state. A field that none of them has is now always reported: a `string | Customer` field refuses a value with more fields than `Customer`, as a `Customer` field does.
  - The path of a field in an array is reported as `lines[].sku`, rather than `lines.[]sku`.
  - Fields more than 20 levels deep in the state are no longer checked.

- a35e050: `stop()` no longer waits up to half a second for a worker that's waiting to read an empty queue again (#444).
- edf6634: A message that fails is now always retried or dead-lettered, whatever it or its error contains (#414). On every transport, some values made the bus throw while it settled the message, so the recoverability policy was never asked or its decision never carried out, and the message was handled again and again without reaching the dead letter queue:

  - An error with data nested thousands of levels deep, or a getter or `toJSON` that throws. It's now logged with the nesting cut off at 100 levels, and an object that can't be read is logged with only its name, message and stack.
  - An error whose `name`, `message` or `stack` isn't a string, or a thrown value that can't be turned into text, such as `Object.create(null)`. The `bus-failure` metadata now always holds text, and `error.name` is truncated to 200 characters.
  - A `messageId` that isn't a string, which only a sender outside the bus can set. It's left out of `bus-failure`, and the message's attributes still have it.
  - A logger that throws on what it's given, such as one that writes JSON. The bus now logs the message again with a copy of its context that JSON can write, and the logger's error in `loggingError`, and carries on. If that throws too, it warns once on the console.

  The errors the bus logs are now limited to about 1,000,000 characters each, and each text in them to 200,000, with `[Truncated]` where something was left out. An error with a 20 MB message, or that refers to the same objects many times, could write a very large log or block the process. A bigint in an error is logged as text.

- 622db44: **Breaking:** a failed workflow handler is now reported as a `WorkflowHandlerFailed`, which names the workflow, the instance's `$workflowId` and the message, and has the error the handler threw as its `cause` (#152). A failed `when` handler used to be logged inside a second `HandlerDispatchRejected`, repeating its message, and neither `when` nor `startedBy` failures named the workflow. The same error is used when the state a handler returned can't be saved. Code that inspected `HandlerDispatchRejected.rejections` for workflow failures should read `cause` instead.
- 9854487: Workflow timeouts: a workflow times out a step by sending itself a delayed message with `deliverAfter` or `deliverAt` and handling it with `when`, as described in the new [Timeouts](https://node-ts.github.io/bus/guide/workflows/timeouts) guide (#259).

  A message whose workflow instance has completed, such as a timeout that arrives after the step it guards, or a reply that arrives after its timeout, is now ignored and logged at `debug`. It used to be logged at `error` as "No existing workflow state found for message". A message that matches no instance at all is logged as a warning, "No workflow instance found for message", instead of an error, naming the message, the workflow and the mapped field, with a hint on how to fix it.

- Updated dependencies [c10a808]
- Updated dependencies [526a49b]
- Updated dependencies [2e6cf65]
- Updated dependencies [8362a5d]
- Updated dependencies [3945647]
- Updated dependencies [85d12f9]
- Updated dependencies [90300b7]
- Updated dependencies [fda2f74]
- Updated dependencies [7e23496]
- Updated dependencies [7a9a212]
- Updated dependencies [8a7c3f3]
- Updated dependencies [38f56bf]
  - @node-ts/bus-messages@2.0.0
