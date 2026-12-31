# @node-ts/bus-nestjs

## 2.5.0

### Patch Changes

- d3c63c9: The handler in the README takes the fields it uses from the message, as in `handle({ creditCardToken, amount })` (#528).
- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

## 2.3.0

### Patch Changes

- f54e741: Describe the packages as the service bus they are, in their npm description, keywords and README (#513).
- Updated dependencies [f54e741]
  - @node-ts/bus-messages@2.3.0

## 2.2.0

### Minor Changes

- c0a2a99: `withShutdownTimeout(25_000)` gives the bus a deadline to stop (#383). `stop()` and `dispose()` share it. Shortly before it's up, `ctx.signal` is aborted with `BusShuttingDown` so that handlers can stop, and their messages go back to the queue. Then the bus closes its connections, even if a handler hangs, and a handler that's still running can't save or send anything. Sends outside a handler after `stop()` reject with `SendTimedOutAtShutdown` instead of waiting for a broker or database that doesn't answer. A `transaction()` rejects with `ShutdownTimeoutPassed` if nothing of it was kept, or with `TransactionOutcomeUnknown` if it may have been. In NestJS that includes `beforeApplicationShutdown` and `onApplicationShutdown`, but not `onModuleDestroy`.

  There's no limit unless you set one. Set it 5 seconds below what your platform gives the process, which is 30 seconds by default on Kubernetes and Amazon ECS.

## 2.1.0

### Minor Changes

- 000286c: `@BusHandler()` and `@BusWorkflow()` classes that a request-scoped or transient factory provides, or a factory that injects a request-scoped provider, are now registered, as long as the class is the provider's token. The same goes for a factory of any scope on Nest 11.0. Before, they were skipped without a word, so their messages were discarded if nothing else handled them.

  If you have one, these handlers now run when you upgrade:

  - Run `bus provision` before you deploy, unless the bus auto-provisions.
  - If the bus has message types, add those of their messages.
  - Remove any `handlerFor()` function you added to call the class, or each message is handled twice.

  The application can fail to start until this is done, or if the bus rejects such a class, its bus isn't registered, or it clashes with the rest of the bus, such as on a bus configured with `asScheduler()`, or a workflow whose state has the same `$name` as another's. The bus logs which classes it newly registered above the error.

  A decorated class that still can't be registered, such as one whose factory returns an object that isn't an instance of it, now logs a warning at startup.

### Patch Changes

- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
- Updated dependencies [7bef0ae]
- Updated dependencies [9eb32a3]
- Updated dependencies [6e2f087]
  - @node-ts/bus-messages@2.1.0

## 2.0.0

### Minor Changes

- 9477922: Class handlers and workflows the container can't resolve are found when the bus starts, not when a message arrives for them (#356):

  - `ContainerAdapter` has an optional `isRegistered(type)`, which says whether `get` can return an instance of a class, such as `type => container.isBound(type)` with inversify. When the adapter has it, `initialize()` calls it for every class handler and class workflow, before connecting or provisioning anything, and throws the new `ContainerRegistrationsMissing`, listing every class it returns `false` for. Leave it out if the container constructs classes that aren't registered.
  - `nestContainer()` in `@node-ts/bus-nestjs` implements it, so a class added in the `configure` or `useFactory` of `BusModule` that isn't a provider now stops the application from starting. Classes registered in any other way still throw `BusClassNotProvided`.

  **Breaking:** without a container, `build()` also throws `ContainerNotRegistered` for a class workflow whose constructor takes arguments, as it does for a class handler. The bus used to construct it with no arguments. Optional parameters count, and those with a default value don't. The error's `classHandlerName` is now `className`. See `MIGRATING.md`.

- c1b949a: Add `@node-ts/bus-nestjs`, a NestJS module for the bus (#268), for NestJS 11 and 12.

  - `BusModule.forRoot({ configure })` and `BusModule.forRootAsync({ imports, inject, useFactory })` register a bus, configured by a factory that's given a `BusConfiguration` (logging through Nest's `Logger`, with no interrupt signals) and returns it with the transport, persistence and message types. The bus is injected as `BusInstance`; named buses with `@InjectBus(name)` and `getBusToken(name)`.
  - Class handlers and workflows are providers of your modules, registered with the bus by `@BusHandler()` and `@BusWorkflow()` or by listing them in `BusModule.forFeature()`, and resolved from Nest's container for each message by `nestContainer(moduleRef)`. Function handlers and `defineWorkflow()` workflows are registered with `BusModule.forFeatureAsync()`, given the providers they close over. Request-scoped providers get a request scope per delivery of a message, so a retry gets new ones (#353), with the message and its attributes as Nest's `REQUEST` (`BusRequest`).
  - The bus is built when the application initializes, and initialized and started when it bootstraps (or by the application, with `lifecycle: 'manual'`); if that fails, it's disposed. Since `BusModule` is global, Nest stops it after the `onModuleDestroy` of every module that isn't global, and disposes it after their `onApplicationShutdown`, so release what handlers use in `beforeApplicationShutdown` or `onApplicationShutdown`. Startup fails with `BusClassNotProvided`, `BusNotRegistered`, `BusAlreadyRegistered`, `BusFeatureNotStatic` or `BusCoreVersionNotSupported`, naming the fix.
  - For a message or workflow state with a field JSON can't restore, such as a `Date`, set `generatedTypes: true` on `@BusHandler()`, `@BusWorkflow()`, `forFeature()` or `forFeatureAsync()`, which don't compile otherwise. The application then fails to start with `MessageTypesMissing` if the bus isn't given generated message types (#376).
  - `createBusForProvisioning(AppModule)` returns the application's bus, built but not initialized, for `bus provision`.

  `bus provision` in `@node-ts/bus-cli` also accepts a module that exports a built, uninitialized bus, or a function that returns one, and exits once it has printed its report, even if the module left handles open. `BusInstance.canStart` in `@node-ts/bus-core` says whether `start()` can be called: false for a send-only bus or one with a `Receiver`.

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 38f56bf: A bus only needs generated message types, from `withMessageTypes()` and `@node-ts/bus-cli`, if its messages or workflow state have fields JSON can't restore. Strings, numbers, booleans, and objects and arrays of them don't need any (#376).

  - Without `withMessageTypes()`, the compiler rejects the messages and state that need message types. In plain JavaScript nothing is checked, so Dates arrive as ISO strings.
  - Once `withMessageTypes()` is called, even with no arguments, every handled message and workflow state needs an entry, or `initialize()` throws `MessageTypesMissing`.
  - A bus without message types logs a warning, once for each message or state, when it sends a message it also handles, or saves workflow state, with a value JSON can't restore that the compiler couldn't see, such as a `Date` in a field typed `any`. It names the message's field, but no keys inside it, which can be data.

- edf6634: A message that fails is now always retried or dead-lettered, whatever it or its error contains (#414). On every transport, some values made the bus throw while it settled the message, so the recoverability policy was never asked or its decision never carried out, and the message was handled again and again without reaching the dead letter queue:

  - An error with data nested thousands of levels deep, or a getter or `toJSON` that throws. It's now logged with the nesting cut off at 100 levels, and an object that can't be read is logged with only its name, message and stack.
  - An error whose `name`, `message` or `stack` isn't a string, or a thrown value that can't be turned into text, such as `Object.create(null)`. The `bus-failure` metadata now always holds text, and `error.name` is truncated to 200 characters.
  - A `messageId` that isn't a string, which only a sender outside the bus can set. It's left out of `bus-failure`, and the message's attributes still have it.
  - A logger that throws on what it's given, such as one that writes JSON. The bus now logs the message again with a copy of its context that JSON can write, and the logger's error in `loggingError`, and carries on. If that throws too, it warns once on the console.

  The errors the bus logs are now limited to about 1,000,000 characters each, and each text in them to 200,000, with `[Truncated]` where something was left out. An error with a 20 MB message, or that refers to the same objects many times, could write a very large log or block the process. A bigint in an error is logged as text.

- Updated dependencies [a67d9cb]
- Updated dependencies [8a7c3f3]
- Updated dependencies [8a7c3f3]
- Updated dependencies [8a7c3f3]
- Updated dependencies [9477922]
- Updated dependencies [1b0b9da]
- Updated dependencies [6526bac]
- Updated dependencies [ab6063a]
- Updated dependencies [809e88a]
- Updated dependencies [c10a808]
- Updated dependencies [674720e]
- Updated dependencies [2be98fa]
- Updated dependencies [874d118]
- Updated dependencies [526a49b]
- Updated dependencies [7c0c781]
- Updated dependencies [2e6cf65]
- Updated dependencies [97b5d6f]
- Updated dependencies [ebc5ca5]
- Updated dependencies [8362a5d]
- Updated dependencies [3945647]
- Updated dependencies [97b5d6f]
- Updated dependencies [85d12f9]
- Updated dependencies [bd3b51e]
- Updated dependencies [90300b7]
- Updated dependencies [8a7c3f3]
- Updated dependencies [e888788]
- Updated dependencies [fda2f74]
- Updated dependencies [a35e050]
- Updated dependencies [e9b193a]
- Updated dependencies [d364118]
- Updated dependencies [2b03414]
- Updated dependencies [7e23496]
- Updated dependencies [7a9a212]
- Updated dependencies [b78d2aa]
- Updated dependencies [93e150d]
- Updated dependencies [c1b949a]
- Updated dependencies [8a7c3f3]
- Updated dependencies [38f56bf]
- Updated dependencies [8a7c3f3]
- Updated dependencies [339f924]
- Updated dependencies [33e17df]
- Updated dependencies [fe2c93b]
- Updated dependencies [8a7c3f3]
- Updated dependencies [5e28d0d]
- Updated dependencies [ce2cba4]
- Updated dependencies [7c0c781]
- Updated dependencies [9e5e621]
- Updated dependencies [ff89dd9]
- Updated dependencies [38f56bf]
- Updated dependencies [031105a]
- Updated dependencies [8362a5d]
- Updated dependencies [38f56bf]
- Updated dependencies [edf6634]
- Updated dependencies [437aa03]
- Updated dependencies [bc380de]
- Updated dependencies [a35e050]
- Updated dependencies [a35e050]
- Updated dependencies [68a4069]
- Updated dependencies [3e30f9b]
- Updated dependencies [b72419b]
- Updated dependencies [aa7096b]
- Updated dependencies [bc50d05]
- Updated dependencies [a35e050]
- Updated dependencies [edf6634]
- Updated dependencies [710bd96]
- Updated dependencies [622db44]
- Updated dependencies [bc50d05]
- Updated dependencies [fb4ede6]
- Updated dependencies [9854487]
  - @node-ts/bus-core@2.0.0
  - @node-ts/bus-messages@2.0.0
