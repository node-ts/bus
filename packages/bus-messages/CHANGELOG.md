# @node-ts/bus-messages

## 2.5.0

### Patch Changes

- 7928a89: The README, `AGENTS.md` and API reference declare messages with `defineCommand()` and `defineEvent()`, and name their fields where they're created, as in `ReserveRoom({ roomId, bookingId })` (#528). Message classes work as before.

## 2.3.0

### Patch Changes

- f54e741: Add JSDoc to the exports that had none, and links to the docs from `Bus`, `handlerFor` and `defineWorkflow` (#513).

## 2.1.0

### Minor Changes

- 6e2f087: Declare a message with a [Standard Schema](https://standardschema.dev), such as one from Zod, Valibot or ArkType: `defineCommand('my-app/place-order')(schema)`. The message is checked when it's created, which throws `MessageSchemaMismatch`, and when it's received, where one that doesn't match is dead-lettered at once with `ReceivedMessageSchemaMismatch`. Handlers get the schema's output, such as a `Date` from an ISO string, without generated message types. Create a message as a handler gets it in tests with `receivedMessage()`.

  Update `@node-ts/bus-messages` and `@node-ts/bus-core` together: an older `@node-ts/bus-core` doesn't apply the schema.

### Patch Changes

- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.
- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.

## 2.0.0

### Major Changes

- 8a7c3f3: **Breaking:** Node.js 24 is now the minimum supported runtime (`engines.node >=24`). The packages are compiled against `@tsconfig/node24` (ES2024), and their dependencies have been upgraded to current versions (#279).

  Every `@node-ts/bus` package is released as 2.0.0, and the adapters now peer on `@node-ts/bus-core` `^2.0.0`, so upgrade them together. See the [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md).

### Minor Changes

- c10a808: Messages can be declared without a class, with `defineCommand` and `defineEvent` (#301).

  - **New `defineCommand` / `defineEvent` and `MessageOf` in `@node-ts/bus-messages`.** `export const PlaceOrder = defineCommand('shop/place-order')<{ orderId: string; at: Date }>()` returns a factory with a static `NAME` that creates plain-object messages (`PlaceOrder({ orderId: '1', at: new Date() })`), and `MessageOf<typeof PlaceOrder>` is their type. An optional `{ version }` sets `$version`. Definitions work anywhere a message class does: `handlerFor`, `bus.send`/`publish`, class handlers' `messageType`, workflows' `startedBy`/`when`, and the startup `MessageTypesMissing` check. `MessageDeclaration`, `MessageClass` and `MessageDefinition` type anything that declares a message.
  - **`bus generate-message-types` reads `defineCommand`/`defineEvent` definitions (including a default export) and exported interfaces and type aliases with a literal `$name`**, so their Dates, Maps, Sets, bigints and nested classes are restored. It warns about every declaration with a `$name` that it skips, saying why: not exported, abstract, `$name` never set or not a literal, generic, sharing a class's `$name`, a definition inside an exported object, a class that inherits its static `NAME`, or re-exported from a file that isn't an entry file. Two interfaces with the same `$name`, and a class whose static `NAME` isn't its `$name`, fail generation.
  - A received message whose `$name` is registered in the message types but has no handler, such as an interface message handled by `withCustomHandler`, is restored as a plain object when the default `JsonSerializer` is used. Custom serializers are called as before.
  - **Breaking:** the handler registry reads a message type's static `NAME` instead of constructing it, so constructors with required arguments or side effects are no longer run at registration. Message classes must have a static `NAME` equal to their `$name`: one without it no longer type checks with `handlerFor`, `startedBy`, `when` or `Handler.messageType`, and throws `MessageNameMissing` at registration. A subclass that inherits its parent's `NAME` throws `MessageNameInherited` instead of being routed as the parent. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md).
  - **Breaking:** `SystemMessageMissingResolver` is removed. Registering a message type without a static `NAME` throws `MessageNameMissing`, which names the class and the fix, and an `undefined` message type (usually a circular import) throws it too instead of a `TypeError`.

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

- 90300b7: Errors explain themselves, `handlerFor` types attributes, and the host can own shutdown (#300):

  - `HandlerDispatchRejected` lists each handler's error in its message and sets `cause`. `ClassHandlerNotResolved` and `ContainerNotRegistered` name the class handler, and the inner errors are labelled with their class. The workflow registry throws `WorkflowRegisteredAfterInitialization`, `WorkflowNameAlreadyRegistered` and `WorkflowStateNotProvided`, each with a `help` field, instead of plain `Error`s.
  - `handlerFor<TMessage, TAttributes>` types the attributes a function handler reads, as `Handler<TMessage, TAttributes>` already does for class handlers. Handlers may return any value, so `handlerFor(PlaceOrder, async order => repository.save(order))` compiles.
  - Class handlers whose constructor takes no arguments no longer need a container: they're constructed with `new`, as class workflows already were. `ContainerNotRegistered` now names the class and is thrown by `build()` for a class handler or class workflow with constructor arguments and no container.
  - `messageAttributes()` in `@node-ts/bus-messages` builds `MessageAttributes` with empty `attributes` and `stickyAttributes`, for tests that call handlers directly.

  **Breaking:** `withAdditionalInterruptSignal(...signals)` is replaced by `withInterruptSignals(signals)`, which replaces the default `SIGINT` and `SIGTERM` instead of adding to them; pass `[]` to listen for none. `ContainerNotRegistered` is no longer thrown for class handlers with no constructor arguments. `ClassHandlerNotResolved` and `ContainerNotRegistered` take the class name as their first constructor argument. `handlerFor`'s handler type parameter moves from second to third. See `MIGRATING.md`.

- fda2f74: Every bus is now isolated from other buses in the same process (#299).

  - **Breaking:** a bus used inside another bus' handler no longer inherits the `correlationId` and sticky attributes of the message being handled, and its `failMessage()` and `returnMessage()` throw `FailMessageOutsideHandlingContext` / `ReturnMessageOutsideHandlingContext` instead of acting on the other bus' message through its own transport. Each bus has its own handling and lifecycle context, and `messageHandlingContext` is no longer exported: use `bus.getHandlingContext()` to read the message a bus is handling.
  - **Breaking:** a transport instance can only be used by one bus, since it holds one queue and one connection. `build()` throws the new `TransportAlreadyInUse` for a transport another bus uses.
  - **Breaking:** serializers and persistence can be shared by several buses. `Serializer.deserialize` and `toClass` take the bus' message types as an optional last argument, and `JsonSerializer` holds no state. Persistence adapters store and return plain JSON values, and the bus restores workflow state with its own serializer and message types, so `@node-ts/bus-postgres` and `@node-ts/bus-mongodb` no longer use `coreDependencies.serializer`. A shared persistence is disposed when the last bus that uses it is disposed.
  - **Breaking:** `defaultLoggerFactory` is replaced by `createDefaultLoggerFactory()`, so each bus has its own logger cache.
  - Generated message types are given to each bus with `Bus.configure().withMessageTypes(...messageTypes)`, which takes the `messageTypes` export of one or more generated files and can be called more than once. `mergeMessageTypes()` merges several the way the bus does.
  - `@node-ts/bus-test` exports its fixtures' generated `messageTypes`, which its suites pass to their buses.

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

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- 38f56bf: A bus only needs generated message types, from `withMessageTypes()` and `@node-ts/bus-cli`, if its messages or workflow state have fields JSON can't restore. Strings, numbers, booleans, and objects and arrays of them don't need any (#376).

  - Without `withMessageTypes()`, the compiler rejects the messages and state that need message types. In plain JavaScript nothing is checked, so Dates arrive as ISO strings.
  - Once `withMessageTypes()` is called, even with no arguments, every handled message and workflow state needs an entry, or `initialize()` throws `MessageTypesMissing`.
  - A bus without message types logs a warning, once for each message or state, when it sends a message it also handles, or saves workflow state, with a value JSON can't restore that the compiler couldn't see, such as a `Date` in a field typed `any`. It names the message's field, but no keys inside it, which can be data.
