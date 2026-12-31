# Migrating to 2.0

Every `@node-ts/bus` package is released as 2.0.0. The adapters peer on `@node-ts/bus-core` `^2.0.0`, so upgrade all the `@node-ts/bus-*` packages you use together. Each package's `CHANGELOG.md` has the full list of changes.

**Name every `@node-ts` package the service uses in one command, each with `@2`.** Without it, npm keeps 1.x, and one at a time, npm refuses the adapters. For example, with Postgres and RabbitMQ:

```sh
npm i @node-ts/bus-core@2 @node-ts/bus-messages@2 @node-ts/bus-postgres@2 @node-ts/bus-rabbitmq@2
```

The others are `bus-mongodb`, `bus-redis`, `bus-sqs`, `bus-sqs-lambda` and `bus-test`. [`bus-class-serializer`](#class-serializer) has no 2.0.

## Upgrading a running service

**First, search your workflow states for these four things.** Fix each one before you start 2.0, or workflows that are running can be lost:

- **`get $name`.** 1.x didn't save the name of a state that declares it as a getter. [Fill it in](#states-with-a-name-getter).
- **Two workflows that share a state**, with the same class in `withState()` or two classes with the same `$name`. [Let what they started finish on 1.x](#workflows-that-share-a-state).
- **A `$name` that the bus uses itself**, such as `inbox`. [Rename it](#states-with-a-reserved-name), with every 1.x instance stopped.
- **A `$name` that you once changed only in case**, or only in characters other than letters, digits, `_`, `.` and `-`. [Update what was saved under the old one](#states-that-were-renamed-in-place).

2.0 refuses to start with any of the first three. `bus provision <module> --dry-run`, on the branch that upgrades the service, throws the same error for the first one it finds, and changes nothing. **Nothing reports the last one**: 2.0 drops the messages for those workflows.

Then 1.x and 2.0 can run side by side, so you can upgrade a service with a rolling deployment, and roll it back the same way. This is what can and can't share a queue and a store during one:

| The service uses                   | 1.x and 2.0 side by side                                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RabbitMQ                           | Yes, with [`queueType: 'classic'`](#rabbitmq). If your virtual host's default queue type is quorum, no: [move to a new queue](https://node-ts.github.io/bus/transports/rabbitmq#moving-to-a-new-queue)                     |
| Amazon SQS                         | Yes                                                                                                                                                                                                                        |
| Workflows on Postgres              | Yes, once you've fixed the states above. For one with a [reserved name](#states-with-a-reserved-name), every 1.x instance has to stop first, and stay stopped. A workflow can start on one version and finish on the other |
| **Workflows on MongoDB**           | **No. [Stop every 1.x instance first](#mongodb)**, or the workflows that are running never finish                                                                                                                          |
| `MongodbPersistence`, no workflows | Yes                                                                                                                                                                                                                        |
| `@node-ts/bus-redis`               | No. [Drain the old queues first](#redis)                                                                                                                                                                                   |

Services on 1.x and 2.0 can also send each other messages, so upgrade them in any order. First update to the last 1.x release, `@node-ts/bus-core` 1.3.3, which this was tested with. Then, for each service:

1. **Find leftover subscriptions**, to messages the service no longer handles, and [remove them](#core). 1.x deletes those messages, and 2.0 dead-letters them.
2. **Change only what the upgrade needs.** Follow the sections below, and keep the names of queues, dead letter queues, schemas and databases. Leave these for a later deployment, once no instance runs 1.x and you won't roll back:
   - **New messages.** An instance on 1.x deletes a message it has no handler for.
   - **`withOutbox()`, `deliverAfter`, `deliverAt` and `ctx.reply()`.** 1.x never sends the messages that 2.0 has stored, doesn't record in the inbox what it handles, and gives its requests no return address.
   - **New fields that hold a `bigint`**, or a Map or Set if the service didn't use `ClassSerializer`, which 1.x can't restore. Lookups by a `Date` too, which 1.x never finds on Postgres.
   - **Boolean attributes on Amazon SQS**, which 1.x reads as the strings `'true'` and `'false'`.
3. **Run `bus provision`** with the new version, while 1.x runs. It adds what 2.0 needs, and 1.x carries on. Don't take the service's create permissions away yet: 1.x needs them each time it starts.
4. **Start instances on 2.0, then stop those on 1.x.** Instances on 1.x can restart or scale meanwhile.
5. **On Amazon SQS, run `bus provision` again** once no instance runs 1.x. Each time one starts, it sets the queue's `maxReceiveCount` and other attributes back to its own.

While both versions run:

- A message that keeps failing can be handled more often than your limit before it's dead-lettered. On RabbitMQ each version counts its own attempts, so one with a limit of 10 was handled up to 22 times, and up to 30 with a rollback. Amazon SQS keeps one count for both, and there it was up to 13 times.
- Only messages that 2.0 dead-letters have failure metadata.

**To roll back**, start instances on 1.x, then stop those on 2.0. If you changed or renamed a workflow state for the upgrade, the 1.x version you go back to needs the same change: one without it doesn't find those workflows. With that, there's nothing to undo in the broker or in Postgres, and RabbitMQ returns the messages that wait in 2.0's retry queues to the service queue by itself. If the service already uses what step 2 leaves for later, first wait until the `outgoing_messages` table is empty. MongoDB with workflows is [different](#rolling-back-on-mongodb).

### States with a `$name` getter

2.0 throws `WorkflowStateNameNotField` for a state with `get $name() { return 'my-app/order-state' }`. Replace the getter with a field: `$name = 'my-app/order-state'`. That isn't enough for the workflows that are running, since 1.x didn't save their name, so fill it in too:

- **On MongoDB**, add it to `GETTER_NAMES` in the [conversion script](#mongodb).
- **On Postgres**, before you upgrade:
  1. **Deploy the field on 1.x**, and stop every instance that has the getter. Don't run both for long: one with the getter can fail to read what one with the field saved, and retries the message.
  2. **Fill in the rows** of each such state. Its table is the `$name` in lower case, with only the letters, digits, `_`, `.` and `-`, such as `my-apporder-state`. The schema is your persistence's `schemaName`. Save this in a file, run it with `psql "<connection string>" -f <file>`, and repeat until it prints `UPDATE 0`. Don't pass it to `psql -c "…"`, where your shell replaces `$name`:

     ```sql
     update "<schema>"."<table>" set data = data || '{"$name": "my-app/order-state"}'
     where not data ? '$name';
     ```

### Workflows that share a state

Two workflows can't share a state class, or have states with the same `$name`. In 1.x each found and changed the other's instances, and 2.0 throws `WorkflowNameAlreadyRegistered`, naming both workflows and the `$name`.

- If the workflows are steps of one process, combine them into one workflow with the same state. A workflow can have several `startedBy`, and running instances carry on.
- Otherwise, give each a state class with a new `$name`. **Don't move or rename what's saved under the old one:** nothing in it says which workflow started an instance. Let those instances finish on 1.x instead:
  1. Give each of the workflows its new state. Also register a copy of each, under another class name, that keeps the old state class and has no `startedBy`. The copies finish the running instances, and new ones use the new states.
  2. Stop every instance of the service, then start this version, still on 1.x. The messages wait in the queue. In a rolling deployment, an instance without the new states would drop messages for them.
  3. Wait until no instance is running under the old `$name`, or under no name if it was a getter. States whose names differ only in case or in removed characters are listed too, and can keep running. In Postgres:

     ```sql
     select data->>'$name' as name, count(*) from "<schema>"."<old table>"
     where data->>'$status' = 'running' group by 1;
     ```

     In MongoDB, with `mongosh`:

     ```js
     db.getCollection('<old collection>').aggregate([
       { $match: { 'data.__status': 'running' } },
       { $sortByCount: '$data.__name' }
     ])
     ```

  4. Remove the copies, and upgrade to 2.0. If an instance never finishes, first decide what to do about it, since 2.0 won't handle its messages. On MongoDB, the instances of the new states have to be [converted](#mongodb), like any other.

### States with a reserved name

A workflow state can't be stored under the name of one of the bus' own tables or collections, in any case or with characters that are removed, such as `/Inbox`. 2.0 throws `WorkflowStateNameReserved` for these:

- **On Postgres**, `inbox`, `outgoing_messages`, `transport_messages`, `transport_queues`, `transport_subscriptions` and `transport_dead_letters`, and the names of their indexes, whichever transport the bus uses.
- **On MongoDB**, `inbox` and `outgoingmessages`.

Such a state worked in 1.x. Give it another `$name`, such as `my-app/inbox`. **This can't be done in a rolling deployment: stop every 1.x instance first.** They have to stay stopped: one with the old `$name` that's restarted recreates the old table or collection and saves new workflows there, which 2.0 doesn't find.

**On MongoDB**, let the state's running workflows finish on 1.x before you stop it. Then follow [the steps for MongoDB](#mongodb), and drop the state's collection before you convert the others:

```js
db.getCollection('<old collection>').drop()
```

Otherwise `bus provision` can fail with `E11000 duplicate key error`. If `bus provision` has already run, a 1.x instance with the old `$name` drops the indexes it made on that collection.

**On Postgres**, you can keep the state's workflows. If its `$name` is a getter, [fill that in](#states-with-a-name-getter) first. Then, with every instance stopped, rename the table before you run `bus provision`. The new table is the new `$name` in lower case, with only its letters, digits, `_`, `.` and `-`, such as `my-appinbox`.

Run this in an interactive `psql` session, not with `psql -c "…"`, where your shell replaces `$name`. `<old name>` and `<new name>` are the state's `$name` before and after, and `<old table>` and `<new table>` their tables:

```sql
begin;
alter table "<schema>"."<old table>" rename to "<new table>";
select data->>'$name', count(*) from "<schema>"."<new table>" group by 1;
update "<schema>"."<new table>" set data = jsonb_set(data, '{$name}', '"<new name>"') where data->>'$name' = '<old name>';
```

If the `update` reports as many rows as the `select` counted for `<old name>`, type `commit;`, and otherwise `rollback;`. If the `select` lists more than one name, such as `Inbox` and `/inbox`, those states shared the table: before you commit, run the `update` for each, with new names that share a table too, such as `my-app/Inbox` and `my-app:inbox`.

Then run `bus provision` and start 2.0. If a 1.x instance with the old `$name` was started first, `bus provision` fails for `inbox` with `column "processed_at" does not exist`. If it's started later, it can't save workflows.

### States that were renamed in place

If you changed a state's `$name` only in case, or only in characters that are removed, such as `Acme/Order` to `acme/order`, it kept its table or collection. 1.x still finds the workflows that were saved under the old `$name`, and 2.0 doesn't.

- **On Postgres**, run this in an interactive `psql` session before you start 2.0, and repeat it until it prints `UPDATE 0`:

  ```sql
  update "<schema>"."<table>" set data = jsonb_set(data, '{$name}', '"<new name>"') where data->>'$name' = '<old name>';
  ```

- **On MongoDB**, run this in `mongosh` after you've [converted the state](#mongodb):

  ```js
  db.getCollection('<collection>').updateMany(
    { 'data.%24name': '<old name>' },
    { $set: { 'data.%24name': '<new name>' } }
  )
  ```

## All packages

- **Node.js 24 or later is required.** Every package declares `engines.node >=24` and is compiled for ES2024.
- **Import only from the package root.** Each package now has an `exports` map. Deep imports such as `@node-ts/bus-core/dist/service-bus/error` fail at runtime with `ERR_PACKAGE_PATH_NOT_EXPORTED`, and TypeScript can't resolve them under `moduleResolution` `node16`, `nodenext` or `bundler`. Import from `@node-ts/bus-core` (or the adapter's root) instead. The errors the packages throw, such as `BusAlreadyInitialized`, are now exported there. If you need something else that isn't exported, please open an issue.
- **A bus creates nothing when it starts.** `initialize()` used to create the queues, topics, subscriptions, exchanges, tables and indexes the bus needs. It now only checks they exist, with read-only calls, and throws `ResourcesNotProvisioned` naming what's missing (see [Provisioning](https://node-ts.github.io/bus/guide/provisioning)):
  - In production, create them at deploy time, with deploy credentials, by running `bus provision <module>` from `@node-ts/bus-cli` (or calling `bus.provision()`) on a module that exports your `BusConfiguration`, or a function that returns one. Then remove the create permissions from the service: each adapter's page lists the runtime permissions it needs, which `bus provision --dry-run --permissions` prints.
  - For local development and tests, add `.withAutoProvision()` to the configuration to keep creating everything at `initialize()`.
  - If the service's credentials can't describe its resources, add `.withResourceVerification(false)`.
  - A topic or exchange is now provisioned for every message in the bus' message types, not only those it handles or has sent, so services can be deployed in any order.
  - **Tell the bus what it sends**, with `withSentMessages(OrderPlaced)`, or by passing the message types of what it sends to `withMessageTypes()`. It matters most for a send-only bus. Publishing no longer creates a topic or exchange the first time a message is sent, so without them a send-only service's topics aren't provisioned and its sends fail.
- **ES modules get their own entry point.** `import` loads an ES module entry and `require` loads the CommonJS build. You don't need to change anything, and named imports like `import { Command } from '@node-ts/bus-messages'` work from ES modules. The ES module entry re-exports the CommonJS build, so code that mixes `import` and `require` still gets one copy of each class.

<a id="class-serializer"></a>

## @node-ts/bus-class-serializer

**The package is removed, along with `class-transformer` and `reflect-metadata`.** The default `JsonSerializer` in `@node-ts/bus-core` now restores Dates, Maps, Sets, bigints and class instances at any depth from message types that `bus generate-message-types` (in the new `@node-ts/bus-cli`) generates from your TypeScript source. To move over:

1. Remove `@node-ts/bus-class-serializer`, `class-transformer` and `reflect-metadata` from your dependencies, and the `import 'reflect-metadata'` line from your entry point.
2. Remove the `@Type(...)` decorators (and any other class-transformer decorators) from your messages and workflow state. If nothing else uses decorators, also remove `experimentalDecorators` and `emitDecoratorMetadata` from your tsconfig.
3. In the package that declares your messages, install `@node-ts/bus-cli` as a dev dependency, generate the message types, and export them:

   ```sh
   npm i --save-dev @node-ts/bus-cli
   npx bus generate-message-types --entry 'src/**/*.ts' --out src/message-types.generated.ts
   ```

   ```ts
   export * from './message-types.generated'
   ```

   Then pass the generated `messageTypes` of every message library a service handles, and its own, to its bus:

   ```ts
   import { messageTypes as orderMessageTypes } from '@my-org/order-messages'
   import { messageTypes } from './message-types.generated'

   Bus.configure().withMessageTypes(orderMessageTypes, messageTypes)
   ```

   Add the command to your `prebuild` script, and `--check` to CI (see [Generating message types](https://node-ts.github.io/bus/guide/serializers/message-types#scripts)). Include the files that declare your workflow state if you want their Dates and classes restored too.

4. Remove `.withSerializer(new ClassSerializer())`. The default serializer uses the message types the bus was given. If the service uses several message libraries, generate the types in each and pass them all to `withMessageTypes()`.

The wire format doesn't change: Dates are ISO strings, Maps are objects and Sets are arrays, as with class-transformer, so messages already in your queues, and workflow state already persisted in Postgres, are read the same way. Fields that class-transformer silently left as strings because they had no `@Type` are now restored too.

With `@node-ts/bus-mongodb`, Dates in workflow state are now saved as ISO strings rather than BSON dates, as they already were without `ClassSerializer`. Workflow state on MongoDB has to be [converted](#mongodb) before 2.0 can read it.

Three things behave differently:

- **Constructors aren't run.** class-transformer called the constructor with no arguments, so field initializers filled in fields missing from the payload. Restored objects are now created from the class' prototype, so those fields stay `undefined`. Don't rely on constructor logic or defaults in messages.
- **Unsupported field types fail generation** instead of failing silently at runtime: functions, unions of types that are restored differently such as `Date | string`, generic classes, fields typed as an abstract class, classes that aren't exported, and so on. The generator lists each one.
- **Values are restored as their declared class**, as with `@Type` without a discriminator: a `CardPayment` in a field declared as `Payment` comes back as a `Payment`.

<a id="core"></a>

## @node-ts/bus-core

- **A message that keeps stopping the process, or always outlasts its lease, is dead-lettered after 10 deliveries in a row that didn't finish**, with a `MessageAbandoned` error. It used to be delivered again without end. It applies to RabbitMQ, Postgres and Redis. Change the limit with `withAbandonedMessageLimit()`, or pass `Infinity` to turn it off. See [Messages that never finish](https://node-ts.github.io/bus/guide/recoverability#messages-that-never-finish).
- **`JsonSerializer` no longer runs constructors.** It creates the received message, or the workflow state read by a persistence adapter, from its class' prototype and copies the parsed fields onto it. Field initializers no longer fill in fields missing from the payload, and constructors that need arguments no longer throw.
- **Maps, Sets and bigints are now written as plain JSON** (an object of the entries, an array and a string) rather than being lost or throwing: `JSON.stringify` wrote a `Map` or `Set` as `{}` and threw on a `bigint`. Without generated message types they're read back as that plain JSON.
- **A bus whose messages have Dates, Maps, Sets, bigints or nested classes needs `withMessageTypes()`.** Pass it the generated message types (see above). Without them, a handler or workflow of such a message doesn't compile, and the error names the fields. In plain JavaScript nothing is checked, so a `Date` arrives as an ISO string. A bus whose messages and workflow state only have JSON fields doesn't need message types.
- **Once `withMessageTypes()` is called, everything the bus receives needs an entry.** At `initialize()`, a bus with handlers or workflows throws `MessageTypesMissing`, naming each handled message and workflow state that has none, whichever serializer it uses. Send-only buses and buses with no handlers aren't checked, and messages handled by `withCustomHandler` are exempt.
- **Call `withMessageTypes()` before registering handlers and workflows**, and register them on what it returns. The compiler now rejects a message or workflow state with a field that JSON can't restore, such as a `Date`, on a configuration without message types, so `withHandler(paymentTaken).withMessageTypes(messageTypes)` no longer compiles. If you configure the bus in steps, keep what's returned: `const typed = bus.withMessageTypes(messageTypes)`. The original variable keeps its type, even if you reassign it. Declare each message's name as `static readonly NAME` with `readonly $name = X.NAME`, so that TypeScript keeps messages apart in a list of handlers, and the check sees them all. These also no longer compile, with or without message types:
  - A helper that registers handlers of any message on a `BusConfiguration`. Take a `BusConfigurationWithMessageTypes`, which only a configuration that was given message types matches.
  - A conditional list spread straight into the call, as in `withHandler(...(flag ? [a, b] : [a]))`, which TypeScript 5.5 and later reports as TS2556. Put it in a variable first: `const handlers = flag ? [a, b] : [a]`, then `withHandler(...handlers)`. The same goes for `withWorkflow()`.
  - Explicit type arguments that mean one message, as in `withHandler<PlaceOrder>(...)`. Leave them out: `handlerFor` types the handler. Handlers of different messages can now be passed in one `withHandler()` call.
  - An inline handler of a generic message class, `{ messageType: Envelope, messageHandler: (m: Envelope<Order>) => ... }`. Use `handlerFor<Envelope<Order>>(Envelope, ...)`. In any inline handler, custom attribute values (`attributes.attributes.tenant`) are `any`, and `handlerFor` types those too.
  - Adding handlers to a workflow held in a variable whose type came from an earlier step: `let workflow = defineWorkflow(OrderState); workflow = workflow.startedBy(...)`. A workflow's type now says which messages it handles, so chain the calls, or annotate the variable as `FunctionWorkflow<OrderState>`, which only a bus with message types accepts.
  - In a subclass of `BusConfiguration`, calling one of its own methods on the result of `this.withMessageTypes(...)`. Call it on `this` in a statement of its own. One that overrides `withMessageTypes()` must return its new type.
- **In `@node-ts/bus-nestjs`, set `generatedTypes: true`** on `@BusHandler()`, `@BusWorkflow()`, `forFeature()` and `forFeatureAsync()` where a message or workflow state has a field that JSON can't restore, such as a `Date`. Without it, they no longer compile. Keep passing the types to the bus in `forRoot()`.
- **Each bus is isolated from other buses in the same process.** A bus used inside another bus' handler no longer inherits the `correlationId` or sticky attributes of the message being handled, and its `failMessage()` and `returnMessage()` throw `FailMessageOutsideHandlingContext` / `ReturnMessageOutsideHandlingContext` instead of acting on the other bus' message. Use the handler context (`ctx.send`, `ctx.failMessage()`, ...) or the bus that's handling the message.
- **`messageHandlingContext` is no longer exported.** Each bus has its own. To read the message being handled outside a handler, e.g. in middleware or code a handler calls, use `bus.getHandlingContext()`. Handlers get the same details from their arguments and context.
- **A transport instance can only be used by one bus.** It holds one queue and one connection, so `build()` throws `TransportAlreadyInUse` when another bus already uses it. Create a transport per bus, or use `withConcurrency()` for more consumers. Serializers and persistence can still be shared, and a shared persistence is disposed when the last bus that uses it is disposed.
- **`Serializer.deserialize` and `toClass` take the bus' message types** as an optional last argument. A custom serializer can use them to restore nested types the way `JsonSerializer` does.
- **Persistence adapters store and return plain JSON values.** `saveWorkflowState` gets workflow state already converted with `toPlain`, and `getWorkflowState` returns state as it was stored; the bus restores its classes with its own serializer and message types. A custom persistence should stop calling `coreDependencies.serializer`.
- **`defaultLoggerFactory` is replaced by `createDefaultLoggerFactory()`**, which each bus calls for its own factory.
- **Configure the bus before `build()`.** `asSendOnly` and every `with*` method on `BusConfiguration` now throw `BusAlreadyInitialized` when called after `build()`. `withConcurrency`, `withContainer`, `withRetryStrategy` (now `withRecoverability`), `withReceiver`, `withMessageReadMiddleware` (now `withMiddleware`) and `withInterruptSignals` (formerly `withAdditionalInterruptSignal`) used to be silently ignored at that point, so move any such calls before `build()`.
- **`BusInstance`'s constructor is private.** Replace `new BusInstance(...)` with `Bus.configure()...build()`. A class that extended `BusInstance` can wrap a built bus instead, or use `withMiddleware()` to change how messages are sent and handled. You can still use `BusInstance` as a type, with `instanceof`, and as an injection token in NestJS and inversify 6 and 7. tsyringe, typedi and inversify 8 no longer type check it as a token: for tsyringe, cast it with `BusInstance as unknown as InjectionToken<BusInstance>` (for inversify 8, `ServiceIdentifier<BusInstance>`), and for typedi, use a string token, such as `Container.get<BusInstance>('bus')`. `InstanceType<typeof BusInstance>` no longer compiles either, so write `BusInstance`.
- **Handlers get a `HandlerContext`.** Function handlers and `Handler.handle` are called with `(message, attributes, ctx)`, and class workflow handlers with `(message, workflowState, attributes, ctx)`. Use `ctx.send` and `ctx.publish` instead of capturing the bus or injecting it. Handlers that declare fewer parameters don't need to change, but code that calls a `FunctionHandler`, `Handler` or `CustomHandler` directly, such as a unit test, must now pass a context. Make it with `handlerContext()`, or `workflowContext()` for a workflow handler, which record what the handler does (see [Testing](https://node-ts.github.io/bus/guide/testing)). `HandlerContext` can gain members in a minor version, which these fakes will have, so a test that passes an object of its own may stop compiling.
- **`WorkflowHandler` parameters are `(message, workflowState, attributes)`.** The type used to say `(message, attributes, state)`, but the bus always called handlers in the new order. If you typed a handler against the old order, swap the parameters.
- **Message classes need a static `NAME` equal to their `$name`.** The bus reads the name from `NAME` without constructing the class, so constructors with required arguments or side effects are no longer run at registration. A class with only `$name = 'my-app/thing'` no longer type checks with `handlerFor`, `startedBy`, `when` or a class handler's `messageType`, and throws `MessageNameMissing` at registration in plain JavaScript. Add `static readonly NAME = 'my-app/thing'` and set `readonly $name = Thing.NAME`. A subclass needs its own `NAME` too: one that inherits its parent's throws `MessageNameInherited`, since it would otherwise be routed as the parent. Message types are now typed as `MessageDeclaration` from `@node-ts/bus-messages` (a message class or a `defineCommand`/`defineEvent` definition) rather than `ClassConstructor`.
- **`SystemMessageMissingResolver` is replaced by `MessageNameMissing`.** It's thrown when a message type has no static `NAME`, or is `undefined`, which usually means a circular import. A message from another system that has no `$name` is still handled with `withCustomHandler` and a resolver.
- **`withAdditionalInterruptSignal` is replaced by `withInterruptSignals(signals)`**, which replaces the default `SIGINT` and `SIGTERM` rather than adding to them. Change `.withAdditionalInterruptSignal('SIGUSR2')` to `.withInterruptSignals(['SIGINT', 'SIGTERM', 'SIGUSR2'])`. Pass `[]` to let your host own shutdown.
- **Call `initialize()` before sending, and `dispose()` after it.** `send()`, `publish()` and `receive()` reject with `InvalidOperation` until `initialize()` has resolved, and once the bus is disposed. The in-memory queue used to drop such a message without an error, so look for tests that send without initializing the bus. A send-only bus needs it too.
- **A signal disposes the bus instead of only stopping it**, so that the process can end by itself. If your application, or a library it uses, listens for the same signal, nothing changes: the bus only stops, and you can send until you call `bus.dispose()`. Otherwise you can remove a listener whose only job was to dispose the bus. A bus that's initialized but not started is disposed too, and a second signal, over a second later, now ends the process, unless it's process 1 of a container (see [Shutting down cleanly](https://node-ts.github.io/bus/getting-started/shutting-down)).
- **Class handlers and class workflows only need a container if their constructor takes arguments.** Without `withContainer`, the bus constructs the others with `new`. If a handler's constructor throws, the message fails with `ClassHandlerNotResolved`. For one that takes arguments, `build()` now throws `ContainerNotRegistered`, which names the class. That's new for a class workflow, which was constructed with no arguments, so its dependencies were `undefined`:
  - Optional parameters count, so a workflow with `constructor(clock?: Clock)`, which worked without a container, now throws. Those with a default value don't, so give it one, such as `constructor(clock: Clock = systemClock)`.
  - Otherwise, pass an adapter to `withContainer()`, or declare the workflow with `defineWorkflow`, whose handlers get their dependencies from closures. A configuration that's only used to provision needs the adapter too, though provisioning never calls it.
- **A container adapter can check its registrations at startup.** Add the optional `isRegistered(type)` to your `ContainerAdapter`, and `initialize()` throws `ContainerRegistrationsMissing`, listing every class handler and workflow the container can't resolve (see [Dependency injection](https://node-ts.github.io/bus/guide/dependency-injection#checking-registrations-at-startup)). An adapter without it works as before. An auto-mocked adapter in a test, such as typemoq's `Mock.ofType<ContainerAdapter>()`, has an `isRegistered` that returns `undefined`, which counts as not registered, so set it up to return `true`.
- **Handler errors say what failed.** `HandlerDispatchRejected`'s message now lists each handler's error and its `cause` is set, and `ClassHandlerNotResolved` and `ContainerNotRegistered` name the class (`classHandlerName` and `className`, the first constructor argument of each). The plain `Error`s thrown by the workflow registry are now `WorkflowRegisteredAfterInitialization`, `WorkflowNameAlreadyRegistered` and `WorkflowStateNotProvided`; code that matched their message text should check the class instead.
- **Workflow handler errors are wrapped in `WorkflowHandlerFailed`.** A failed `startedBy` or `when` handler, or a failure to save the state it returned, now appears in `HandlerDispatchRejected`'s `rejections` as a `WorkflowHandlerFailed` naming the workflow, the instance's `$workflowId` and the message, with the original error as its `cause`. A failed `when` handler used to be a nested `HandlerDispatchRejected`, and a failed `startedBy` handler the error itself, so code that checked those rejections should read `cause` instead.
- **Lifecycle hooks and read middleware are replaced by `withMiddleware()`.** The eight emitters on `BusInstance` (`beforeSend`, `beforePublish`, `afterSend`, `afterPublish`, `afterReceive`, `beforeDispatch`, `afterDispatch` and `onError`), their payload types (`BeforeSend`, `BeforePublish`, `AfterSend`, `AfterPublish`, `AfterReceive`, `BeforeDispatch`, `AfterDispatch` and `OnError`), `withMessageReadMiddleware()`, `MiddlewareDispatcher`, and `TypedEmitter` with its `Listener` and `Unsubscribe` types are removed, and `Middleware` and `Next` are now the async middleware types below. Register a `BusMiddleware` with `incoming`, `handler` and `outgoing` stages instead (see [Middleware](https://node-ts.github.io/bus/guide/middleware)):
  - `withMessageReadMiddleware(fn)` → `withMiddleware({ incoming: (ctx, next) => fn(ctx.transportMessage, next) })`. A middleware must now return a promise, so make a synchronous one `async`. An incoming middleware that doesn't call `next()` now has its message deleted, where read middleware left it in flight.
  - `beforeSend` / `beforePublish` → an `outgoing` middleware, before `await next()`. It gets `{ kind, message, attributes, headers }`, where `kind` is `'send'`, `'publish'`, or `'reply'` for a message sent with the new `ctx.reply()`.
  - `afterSend` / `afterPublish` → an `outgoing` middleware, after `await next()`. Inside a handler that resolves once the message is buffered in the handler's outbox, not when it's sent.
  - `afterReceive` → an `incoming` middleware, before `next()`. `afterDispatch` → after `await next()`.
  - `beforeDispatch` → a `handler` middleware, which wraps each handler and gets its `handlerName`.
  - `onError` → an `incoming` middleware that wraps `await next()` in a `try`/`catch` and rethrows. Not rethrowing marks the message handled.
- **`Transport.send` and `Transport.publish` take an optional third argument**, `TransportSendOptions`, with the `headers` set by outgoing middleware. A custom transport keeps working without it; write the headers natively to support them. To reject a message that can't be sent, implement the new optional `assertSendable({ message, attributes, headers, destination })`, which the bus calls before buffering, storing or sending it. Throw `TransportHeaderReserved` there for a header name the transport uses itself, and `MessageNotSendable` for what the broker would always refuse. `TransportSendOptions` also has an optional `timeoutMs`, set for messages the bus has stored and will send again. If your transport holds messages back while it reconnects, reject within that time and don't send the message afterwards.
- **`handlerFor` takes the attributes type second.** Its type parameters are now `<TMessage, TAttributes, THandler>`, so code that passed the handler type as the second type argument must move it to the third. Handlers may now return any value.
- **Class workflow handler names are type checked.** `startedBy(Message, 'handler')` and `when(Message, 'handler')` only compile when the named method takes that message (and the state, attributes and `HandlerContext` it's called with) and returns changes to the workflow state or nothing, with no fields that aren't in the state. Most handlers the compiler now reports would have failed or saved the wrong fields at runtime, so fix them. Some code that worked is rejected too:
  - `configureWorkflow` must type its mapper with its own workflow class, such as `WorkflowMapper<OrderState, OrderWorkflow>`. With `any` or `this` as the workflow type no handler name compiles, and a mapper typed with a different workflow class doesn't compile.
  - Handler methods must be public. Make protected or private handlers public.
  - A generic workflow (`class OrderWorkflow<TState extends OrderState> extends Workflow<TState>`) must type its mapper with a concrete state, such as `WorkflowMapper<OrderState, OrderWorkflow<OrderState>>`, since a handler can't be checked against a state that's still a type parameter.

  `WorkflowHandler`'s parameters are now required, `completeWorkflow()` and `discardWorkflow()` return `WorkflowStateChange<TState>`, and `WorkflowMapper`'s `onStartedBy` and `onWhen` store handler names as `string` (`OnWhenHandler` no longer takes type arguments).

- **Class workflows are only created to handle a message.** When the bus provisions or initializes, it reads `configureWorkflow()` from an instance created from the class' prototype, without running its constructor, instead of first resolving the workflow from the container, or constructing it. A `configureWorkflow()` that uses the workflow's fields or injected dependencies now finds them `undefined`, and if it throws or passes the mapper an undefined message, handler name or lookup, `provision()` or `initialize()` throws `WorkflowConfigurationFailed` naming the workflow. A `configureWorkflow` declared as an arrow function property must become a method. Map messages with only the mapper and values that don't come from the instance, and use dependencies in the handler methods. A workflow the container can't resolve now fails each message it handles with `WorkflowHandlerFailed`, as a class handler does, rather than failing `initialize()`. `testWorkflow()` reads `configureWorkflow()` the same way, so its `createWorkflow` is only called for each message.
- **Two workflows can't share a state, or have states with the same `$name`.** 1.x accepted them, unless the classes had the same name too, and each then found and changed the other's instances. `initialize()` and `provision()` now throw `WorkflowNameAlreadyRegistered`, naming both workflows and the `$name`. Before you upgrade, [let the workflows that are running finish on 1.x](#workflows-that-share-a-state).
- **The `$name` of a workflow state must be a field**, not a getter, which isn't saved with the state. `defineWorkflow()`, `initialize()` and `provision()` throw `WorkflowStateNameNotField`. Before you upgrade, [fill in the names 1.x didn't save](#states-with-a-name-getter).
- **`Transport` has a required `endpointName`**, the name of the queue the bus receives from. A custom transport must add it, such as `get endpointName() { return this.configuration.queueName }`. `InMemoryQueue` takes an optional `endpointName`, `in-memory` by default.
- **Every message the bus sends has a `messageId` and a `sentAt`** in its `MessageAttributes`: a new UUID and an ISO 8601 timestamp, unless you pass your own to `send` or `publish`. Unlike `correlationId`, they aren't copied from the message being handled. A custom transport must carry them with the message and keep them across retries and in the dead letter queue (see [Custom transports](https://node-ts.github.io/bus/transports/custom)). Tests that compare a handler's attributes with `toEqual` may need `toMatchObject` or `expect.objectContaining`.
- **Retry strategies are replaced by a recoverability policy.** `withRetryStrategy()`, `RetryStrategy`, `DefaultRetryStrategy` and `CoreDependencies.retryStrategy` are removed. The bus now decides both the delay and when a message is out of attempts, with the policy passed to `withRecoverability()`: a function of the failure that returns `retry(delay)` or `deadLetter()` (see [Recoverability](https://node-ts.github.io/bus/guide/recoverability)). The default, `defaultRecoverability()`, makes 10 attempts with the same exponential delays as `DefaultRetryStrategy`, so a bus that didn't configure retries behaves as before.
  - `withRetryStrategy(new DefaultRetryStrategy())` → remove it, or `withRecoverability(defaultRecoverability())`.
  - A custom `RetryStrategy` → `withRecoverability(defaultRecoverability({ delay: failedAttempts => ... }))`. `calculateRetryDelay` was given the attempts that had failed before, starting from 0; `delay` is given the failures counting the current one, starting from 1, so `calculateRetryDelay(n)` is `delay(n + 1)`.
  - `maxRetries` on `InMemoryQueue` or `RabbitMqTransport` → `defaultRecoverability({ maxAttempts })`. `maxRetries: 0`, to never retry, is `withRecoverability(() => deadLetter())`.
- **`failMessage()` and `returnMessage()` take effect once handling finishes.** The bus now settles each message once, after the incoming middleware and handlers finish. `failMessage()` dead-letters the message even if the handler then throws, instead of also retrying it, and `returnMessage()` counts as a failed attempt, so the policy decides its delay and dead-letters it once it's out of attempts. Neither acts on the transport straight away, and code after them still runs, but the messages the message's handlers send are now dropped and a workflow handler's state changes aren't saved, as when it throws.
- **The handlers of a message share one outbox, which holds their workflow state too.** The workflow state the handlers of a message save and the messages they send are held until they all resolve, and dropped if any of them throws or calls `failMessage()` or `returnMessage()`. Then the state is saved, checking its `$version` as before, and the messages are sent. Both used to happen as each handler resolved, so a handler that resolved kept its state and sent its messages even when another handler of the same message failed: the retry sent the messages again, started a second workflow instance, or skipped sending because the workflow's state said it already had. A handler middleware that throws now drops what every handler sent and saved, too, and handler middleware no longer sees the workflow state saved when `next()` resolves. If a handler's messages must be sent whatever its siblings do, give it a message of its own. When several workflows handle one message and saving one's state fails after another's was saved, the messages of the workflow whose state was saved are still sent, and may be sent again by the retry; configure `withOutbox()` for a bus where several workflows handle one message. To save the state and the messages in one transaction, so a crash or a broker outage between them loses nothing, configure the new [transactional outbox](https://node-ts.github.io/bus/guide/outbox) with `withOutbox()`.
- **Dead-lettered messages carry a `bus-failure` header** with their failure metadata, as JSON. Transports reserve the name, so outgoing middleware that set a `bus-failure` header now throws `TransportHeaderReserved`.
- **The `Transport` interface changes for recoverability.** A custom transport must:
  - set `failedAttempts` on each `TransportMessage` it reads: how many times handling it failed before, `0` on its first delivery.
  - take the delay as the second argument of `returnMessage(message, delay)`, and stop dead-lettering messages there. The bus calls `fail()` when the policy dead-letters a message.
  - take the failure metadata as the second argument of `fail(message, failure)`, write it on the dead-lettered copy as a `bus-failure` header with `toFailureHeader()`, and remove the message from the service queue. The bus no longer calls `deleteMessage()` after `fail()`.
- **A message with no handler is kept instead of deleted.** It fails with a `HandlerNotRegistered` error, so the recoverability policy retries it, for about 41 minutes by default, then moves it to the dead letter queue. That way a rolling deployment doesn't lose a new message that an old instance reads first (see [Messages with no handler](https://node-ts.github.io/bus/guide/recoverability#messages-with-no-handler)). It also applies to messages without a `$name` that no custom handler matches, and to replies the requester doesn't handle.
  - **Before you upgrade, find leftover subscriptions.** A queue that's still subscribed to a message the service no longer handles used to delete it. Now each one is retried and fills the dead letter queue. 1.x has neither command that finds them, so run them from the branch that upgrades the service: [`bus prune`](https://node-ts.github.io/bus/guide/provisioning#pruning) on Amazon SQS and RabbitMQ, which only lists them without `--apply`, or `bus provision --dry-run` on other transports, to compare with the queue's subscriptions. Keep any you made by hand, such as for a custom handler without a `topicIdentifier`, which `--dry-run` never lists, and [remove the rest](https://node-ts.github.io/bus/guide/recoverability#leftover-subscriptions) if the running version doesn't handle them either. For other buses, `bus prune --apply` removes subscriptions made by hand to topics or exchanges the bus doesn't handle, so [name each one to keep with `--keep`](https://node-ts.github.io/bus/guide/provisioning#pruning). The version you run now also logs the error `No handlers were registered for message` once per `messageName` in each process, though its default logger only prints it when `DEBUG` is set.
  - To stop it after upgrading, or for a subscription you can't remove yet, discard its messages by name: `withUnhandledMessages({ discard: ({ $name }) => $name === 'my-app/order-archived' })`. `withUnhandledMessages({ discard: true })` goes back to deleting them all, and to losing messages in a rolling deployment.
  - **Your own recoverability policy now gets these messages.** One that never dead-letters retries them forever, so make sure it stops. One with few attempts or short delays may dead-letter them before a deployment finishes.
  - Instances on the earlier version still delete these messages, so the deployment that upgrades a service isn't protected. Add new messages in a later one.
  - Incoming middleware gets the error from `next()`, which used to resolve. The log message `No handlers registered for message. Message will be discarded` is gone, and `No handlers were registered for message` is now a warning, so update any alerts on them.
  - `InMemoryQueue` still drops messages with no handler. `sendToAddress()`, which `ctx.reply()` uses, now drops them too, and logs a warning.
- **A `Receiver` applies the recoverability policy.** A message that fails is returned to the transport with the policy's delay and reported to the host as failed, as before, or moved to the dead letter queue with `transport.fail()` and reported as handled. A custom receiver must set `failedAttempts` on the messages it returns.
- **A persistence that stores outgoing messages must keep each message's `destination`.** The transactional outbox stores replies as `OutgoingMessage`s of `kind` `reply`, with the address they're sent to in `destination`, so store it and return it when the message is claimed.
- **A persistence that stores outgoing messages is used by every bus.** To support [delayed delivery](https://node-ts.github.io/bus/guide/delayed-delivery), a bus prepares its persistence even when it's send-only, and `initialize()` initializes it, even without workflows, when it implements the new optional `storeOutgoingMessages`, `claimDueOutgoingMessages`, `deleteOutgoingMessages` and `releaseOutgoingMessages` (as `InMemoryPersistence`, `PostgresPersistence` and `MongodbPersistence` do). A started bus checks it every second for messages that are due, and `dispose()` disposes it unless another bus still uses it. A send-only bus configured with `withPersistence()` now connects to the database at `initialize()` and disconnects at `dispose()`, which ends a `pg` `Pool` or `MongoClient` you passed in, so dispose that bus last or give it a persistence of its own. A bus without workflows that uses `PostgresPersistence` or `MongodbPersistence` now needs a reachable database at startup, and its outgoing messages table or collection, which `bus provision` creates (see "A bus creates nothing when it starts" above).
- **A bus is stopped when `start()` rejects, and can't be used after `dispose()`.** Call `start()` again to retry. `stop()` isn't needed first. On a bus that's stopped or was never started, it now resolves instead of throwing `InvalidBusState`, and on one that's stopping, it waits for that. Every other lifecycle method throws `InvalidOperation` once the bus is disposed, so build another bus, with a new transport. `dispose()` waits for your handlers, middleware and `transaction()` work that had begun, and then 25 seconds for a broker or database that doesn't answer. `stop()` does too, and then logs an error and resolves with the bus still `stopping`, where it waited for good (see [Shutting down cleanly](https://node-ts.github.io/bus/getting-started/shutting-down)).
- **Handlers and concurrency values the bus can't use now throw.** Most of them started a bus that handled nothing or failed every message. Numeric strings and fractions passed to `withConcurrency()` did work, and need changing:
  - `withHandler()` and `withCustomHandler()` throw `HandlerNotRecognized` for anything they can't call, such as a class whose `handle` is a property holding an arrow function. Declare `handle` as a method.
  - `withConcurrency()` throws `ConcurrencyInvalid` for anything but a positive integer. `NaN` started a bus that never read a message, so give an environment variable a default. Convert a numeric string such as `'4'`, which plain JavaScript could pass, with `Number()`, and round a fraction such as `1.5`, which used to be rounded up. The plain `Error` thrown for values under 1 is now a `ConcurrencyInvalid` too.
- **Sending a message whose class has a static `NAME` that isn't its `$name` throws `MessageNameMismatch`.** Handlers are subscribed to `NAME`, so they never received it. Set `readonly $name = Thing.NAME`. If other services already use the `$name`, change `NAME` to it instead. When a handler sends such a message, `defaultRecoverability()` dead-letters the message being handled on its first failure. Plain objects, messages from `defineCommand` and `defineEvent`, and messages already stored to send later aren't affected.
- **Every message sent by a bus that receives messages has a `replyTo` attribute**, its transport's `returnAddress` or `endpointName`. Send-only buses and schedulers don't set it. Pass `replyTo: undefined` to `send()` or `publish()` to leave it out. Received attributes include it, so a test that compares a handler's attributes with `toEqual` needs `replyTo` too, or `toMatchObject`.
- **A custom transport implements `sendToAddress(address, message, attributes, sendOptions)`** to support `ctx.reply()`: it sends the message straight to the queue at a return address, bypassing topic routing, and throws `EndpointNotFound` when there's no queue there. Without it, `build()` [throws `TransportMethodsMissing`](#custom-transports-need-two-more-methods). Carry the new `replyTo` attribute with every message, and reserve the header name it's written under, if any. Give the transport a `returnAddress` if its queue names aren't enough for other services to reach its queue. If an address could reach something other than a queue, such as a URL, check it in the optional `resolveReturnAddress(address)` and in `sendToAddress()`, and throw `ReturnAddressInvalid`.
- **`defaultRecoverability()` dead-letters reply errors on the first failure**: `DelayedReplyNotSupported`, `ReturnAddressMissing`, `ReturnAddressInvalid` and `EndpointNotFound` (`ALWAYS_UNRECOVERABLE`), whatever its `unrecoverable` option is.
- **`Persistence.initializeWorkflow` is removed.** A custom persistence creates its tables, collections and indexes in the new optional `provision({ workflows, dryRun })`, which returns a `ProvisioningPlan`, and gets the bus' workflows in `initialize({ workflows, verifyResources })`, where it checks they exist, rather than creating them, when `verifyResources` is set. Each of `workflows` has a `workflowStateType`, and the `lookupFields` its messages look it up by, instead of the mappings that `initializeWorkflow` was called with.
- **`Transport.initialize()` gets `verifyResources` and `autoProvision`.** A custom transport creates its queues and subscriptions in the new optional `provision()`, and `initialize()` checks they exist when `verifyResources` is set. Only create resources at runtime, such as the topic of a message being sent, when `autoProvision` is set.
- **Transports and persistence are given only what they need.** This only matters to a custom one. The compiler finds most changes, but not a leftover `disconnect()`, or a persistence that still uses more than the logger factory it's given:
  - `Transport.initialize()` gets names instead of the `handlerRegistry`: use `handledMessageNames` for `handlerRegistry.getMessageNames()`, and `topicIdentifiers` for `handlerRegistry.getExternallyManagedTopicIdentifiers()`. `isHandled(message)` tells whether the bus has a handler for a message, for a transport that must drop the others. `provision()` and `prune()` get the same names.
  - `Transport.disconnect()` is removed. Move what it closes to `dispose()`, which the bus called straight after it. A leftover `disconnect()` still compiles, but the bus never calls it, so its connections stay open. `dispose()` is called again if the bus is disposed twice, so closing them again must do nothing.
  - `Transport.dispose()` and `Persistence.dispose()` get `{ signal }`. It's aborted once the broker or database has had 25 seconds to answer, which can be while other calls are in progress. Destroy the connections then, so that those calls reject and the process can exit, with `closeOrDestroy()` from `@node-ts/bus-core`. If `connect()` rejects, leave no connection open, since it's now called again when the application tries again.
  - `returnMessage()` can throw `MessageNotSendable` when the broker would refuse the retry however often it's tried. The bus then dead-letters the message with the error of its handler.
  - `CoreDependencies` only has `loggerFactory` and `messageSerializer`. Serialize messages with the second, rather than with `serializer`.
  - `MessageSerializer` is now an interface, with `serialize(message)` and `deserialize(body)`, instead of a class. Where you constructed one, such as in an adapter's test, pass a plain object with those two functions. `deserialize()` returns a `Message`, and takes no type argument.
  - `Persistence.prepare()` gets `PersistenceDependencies`, which only has the `loggerFactory`. A `prepare(coreDependencies: CoreDependencies)` still compiles, but its `messageSerializer` is undefined.
  - `Persistence.getWorkflowState()` gets one object, `{ workflowStateType, field, value, includeCompleted }`, instead of a mapping, a message and its attributes. Find the state whose `field` has the `value`: the bus runs the lookup, and doesn't call the persistence for a message without a value. `value` is a string, number or boolean, as it's stored in the state, and should only match a field of the same type.
- **A workflow's `lookup` returns a value of the type of the field it maps to**: a string, number, bigint, boolean or Date. The compiler reports one that doesn't, such as a number for a field that's a string, so convert it in the lookup, e.g. `lookup: message => String(message.orderNumber)`. A message that has any other type of value there finds no workflow, and the bus logs a warning. A `defineWorkflow` over a generic state, such as `T extends OrderState`, only compiles if the mapping is annotated as a `MessageWorkflowMapping<OrderPaid, T>`, and an annotated mapping's lookup type isn't checked.
- **Logs no longer hold message bodies, attributes, return addresses or workflow state**, at any level. They have the message's name, its id, how many attempts failed and the error. Update alerts and queries that read more from them. A message that isn't JSON fails with a `ReceivedMessageInvalid`, which doesn't quote it, instead of a `SyntaxError`.
- **Some exports are removed.** Use these instead:
  - `BusInitializeOptions` → `Bus.configure().asSendOnly()`, for its `sendOnly`. Nothing took the type.
  - `assertUnreachable(value)` → `value satisfies never`, or a function of your own that takes a `never` and throws.
  - `MessageName` → `string`.
  - `BusInstance.dispatchMessageToHandler()` → in a test, call the handler with a fake context from [`handlerContext()`](https://node-ts.github.io/bus/guide/testing). Elsewhere, send the message.
  - `TypedEmitter`, for events of your own → `EventEmitter` from `node:events`.
- **Exports marked `@internal` are only for the `@node-ts` packages**, and can change in a minor version, so stop using them. For `sleep`, use `setTimeout` from `node:timers/promises`.
- Warnings and errors from the default logger now go to stderr even without `DEBUG` set. Pass your own logger with `withLogger` to change that.
- The default logger no longer uses the `debug` package. `DEBUG` takes the same patterns, but in a terminal logs start with the time rather than being coloured and ending with `+0ms`, and `DEBUG_COLORS`, `DEBUG_DEPTH` and the other `DEBUG_*` variables do nothing. To keep them, pass a logger that writes with `debug` to `withLogger`.
- `jest.mock('node:crypto')` and `jest.mock('node:timers/promises')` no longer reach the bus. Replace the function on the module instead: `jest.spyOn(crypto, 'randomUUID')`, with `import crypto from 'node:crypto'`.

## @node-ts/bus-cli

- **`bus provision <module>`** is new: it creates what the bus a module exports needs, at deploy time (see above).
- **`bus generate-message-types`** is new: it writes the message types that `withMessageTypes()` takes, for messages and workflow state with fields JSON can't restore. It prints a warning for each declaration with a `$name` that it skips, saying why, and fails for a message class whose static `NAME` isn't its `$name`.

<a id="mongodb"></a>

## @node-ts/bus-mongodb

**A service with workflows can't run 1.x and 2.0 side by side.** They store the keys of workflow state differently (1.x has `__status` where 2.0 has `%24status`), so neither finds the other's workflows. An instance that gets a message for one logs that there's no such workflow and deletes the message, **so the workflow never finishes**. Upgrade it in this order. Services without workflows aren't affected, and [upgrade like any other](#upgrading-a-running-service).

1. **Stop every 1.x instance**, and make sure none can start again. Messages wait in the queue meanwhile.
2. **Back up the workflow collections**, which you need to roll back. There's one per workflow state: its `$name` in lower case, with only the letters, digits, `_`, `.` and `-`, so `my-app/order-state` is in `my-apporder-state`. `mongosh "<connection string>" --eval "db.getCollectionNames()"` lists them. For each, run:

   ```sh
   mongodump --uri "<connection string>" --collection "<collection>" --out backup
   ```

   **Check that each prints `done dumping`, with the number of documents.** For a collection that doesn't exist, it saves nothing and still exits without an error.

3. **Convert the workflow state and drop the old indexes** with the script below. Before it, drop the collection of a state with a [reserved name](#states-with-a-reserved-name). After it, update the states that were [renamed in place](#states-that-were-renamed-in-place). **Never run it, or drop the indexes yourself, while a 1.x instance runs.** `bus provision` refuses to run while those indexes exist, and that's the only thing that stops the two versions from running together.
4. **Run `bus provision`** with the new version.
5. **Start 2.0.**

In these commands, `<connection string>` has your persistence's `databaseName` before any options: `mongodb://localhost:27017/<database>?replicaSet=rs0`. If the user was created in the `admin` database, add `authSource=admin` to the options. The user needs the `readWrite` role on the database.

If every workflow can finish on 1.x before you stop it, there's nothing left to convert, but run the script all the same, since it drops the indexes. Save it as `convert-workflows.js`, and run it with `mongosh "<connection string>" convert-workflows.js`:

```js
// The fields of your workflow states whose name has a `$` or `__` in it
const FIELDS = ['$workflowId', '$name', '$status', '$version']
// The `$name` of each state that declares it as a getter
const GETTER_NAMES = []

const ESCAPES = { '%': '%25', $: '%24', '.': '%2E' }
const encodeKey = key => key.replace(/[%$.]/g, char => ESCAPES[char])
const encode = value => {
  if (Array.isArray(value)) return value.map(encode)
  if (value instanceof Date) return value.toISOString()
  if (!value || typeof value !== 'object' || value._bsontype) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [encodeKey(key), encode(item)])
  )
}

// By what 1.x saved them as: the key of a field, and the collection of a state
const fields = new Map(FIELDS.map(name => [name.replace('$', '__'), name]))
const names = new Map(
  GETTER_NAMES.map(name => [name.replace(/[^\w.-]/g, '').toLowerCase(), name])
)
const savedBy1x = {
  'data.__version': { $exists: true },
  'data.%24version': null,
  $expr: { $eq: ['$version', '$data.__version'] }
}
const convert = (collection, { _id, version, data }) => {
  data.__name ??= names.get(collection.getName())
  const encoded = Object.entries(data).map(([key, value]) => [
    encodeKey(fields.get(key) ?? key),
    encode(value)
  ])
  const update = { $set: { data: Object.fromEntries(encoded) } }
  return { updateOne: { filter: { _id, version, ...savedBy1x }, update } }
}

// The indexes 1.x made have the names that 2.0 uses, on other fields
const oldIndexes = collection =>
  collection.getIndexes().filter(({ name, key }) => {
    const paths = Object.keys(key)
    return (
      name.endsWith('_idx"') &&
      (paths.join() === '_id,version' || paths[0].startsWith("data.'"))
    )
  })
const collections = db
  .getCollectionInfos({ type: 'collection' })
  .filter(({ name }) => !name.startsWith('system.'))
  .map(({ name }) => db.getCollection(name))
  .filter(
    collection =>
      oldIndexes(collection).length ||
      collection.findOne(savedBy1x) ||
      collection.findOne({ 'data.%24version': { $exists: true } })
  )
print(`Workflow collections in ${db.getName()}: ${collections.length}`)

const problems = collections.length ? [] : ['Is this the right database?']
if (fields.size < FIELDS.length || names.size < GETTER_NAMES.length) {
  problems.push('1.x saved two entries of FIELDS or GETTER_NAMES as the same')
}
for (const collection of collections) {
  const name = collection.getName()
  const keys = collection.aggregate([
    { $match: savedBy1x },
    { $project: { field: { $objectToArray: '$data' } } },
    { $unwind: '$field' },
    { $group: { _id: '$field.k' } }
  ])
  keys.forEach(({ _id: key }) => {
    if (key.includes('__') && !fields.has(key)) {
      problems.push(`${name}: add the field that 1.x saved as ${key} to FIELDS`)
    }
  })
  const unnamed = collection.findOne({ ...savedBy1x, 'data.__name': null })
  if (unnamed && !names.has(name)) {
    problems.push(`${name}: add the $name of its state to GETTER_NAMES`)
  }
}
if (problems.length) {
  throw new Error(`Nothing was changed.\n${problems.join('\n')}`)
}

for (const collection of collections) {
  let converted = 0
  const found = collection.find(savedBy1x)
  while (found.hasNext()) {
    const updates = []
    while (updates.length < 100 && found.hasNext()) {
      updates.push(convert(collection, found.next()))
    }
    converted += collection.bulkWrite(updates).modifiedCount
  }
  const left = collection.countDocuments({ 'data.%24version': null })
  print(`${collection.getName()}: converted ${converted}, ${left} left`)
  if (left) {
    throw new Error('1.x is still running, or did not save what is left')
  }
  oldIndexes(collection).forEach(({ name }) => collection.dropIndex(name))
}
if (collections.some(collection => collection.findOne(savedBy1x))) {
  throw new Error(
    'A 1.x instance is still running. Stop it, and run this again'
  )
}
```

**Only go on if it exits without an error.** It prints the database, and what it converted in each workflow collection. 100,000 small workflows took about 10 seconds. If it was interrupted, run it again: it skips what it has converted. If it stops with an error, it says why:

- **A field to add to `FIELDS`**, because its name has `__` in it, or a `$`. 1.x saved `total$` and `total__` under the same key, so only your code can tell which it is. Add the name as it's in your workflow state, such as `'total$'`. Fields of nested objects aren't affected.
- **A `$name` to add to `GETTER_NAMES`**, because the state declares it as a [getter](#states-with-a-name-getter).
- **A 1.x instance is still running**, or documents are left. Stop every 1.x instance and run it again. Documents that are still left were saved in a workflow collection by something other than 1.x: move them elsewhere.

It stores dates as 2.0 does, as ISO strings, so they need [generated message types](#class-serializer) to be read as `Date`s.

### Rolling back on MongoDB

1.x can't read what 2.0 saves, and there's no script to convert it back. Either:

- **Let the workflows finish on 2.0 first.** Stop what starts new ones, wait until none is running, then stop every 2.0 instance and start 1.x. Nothing is lost.
- **Restore the backup.** Stop every 2.0 instance, run `mongorestore --uri "<connection string>" --drop --collection "<collection>" "backup/<database>/<collection>.bson"` for each collection, check that it prints how many documents it restored, and start 1.x. **What the workflows did on 2.0 is lost**: those that started on it are gone, and the others go back to where they were. The messages 2.0 handled for them aren't delivered again, so a workflow that was waiting for one never finishes.

### What else changes

- **State that was saved elsewhere since it was read throws `WorkflowStateVersionConflict`**, which `@node-ts/bus-core` exports, instead of `WorkflowStateNotFound`. The message is retried as before.
- **The `mongodb` driver is now version 7 or 8** (MongoDB server 4.4 or later). `MongodbPersistence` takes a `MongoClient` from `mongodb` 7.9.1 or later, so upgrade your own copy of the driver, with `npm i mongodb`. If you share a client with Mongoose or TypeORM, [install the version they use](https://node-ts.github.io/bus/persistence/mongodb#installation).
- **Workflow state keys use a new encoding** at every depth: `%` is stored as `%25`, `$` as `%24` and `.` as `%2E`, instead of the old `__` scheme.
- **Collections and indexes are created by `bus provision`, not `initialize()`.** The service now needs only `find`, `insert`, `update` and `listIndexes` on its collections (and `remove` on `outgoingmessages` and `inbox`), and `listCollections` on the database.
- **An `inbox` collection is provisioned**, which records the messages each endpoint has handled with `withOutbox()`, so a copy of one is skipped. It has a unique index on `{ endpoint, messageId }` and a TTL index that removes records after 7 days. `initialize()` checks it exists, like the other collections, so run `bus provision` before starting a service on this version.
- **`withOutbox()` is supported, on a replica set or a sharded cluster.** On a standalone server, a bus configured with it throws `ReplicaSetRequired` from `initialize()`.
- **A workflow lookup no longer matches a field that holds an array.** A `mapsTo` field with an array used to match when the array contained the value, and now matches nothing. Map to a field that holds a single value instead. The compiler reports such a mapping, unless it's annotated or cast.
- **Workflow state lookups also match the state's `$name`.** States whose names differ only in case or in removed characters, such as `@acme/orders` and `acme/orders`, share a collection, and could read each other's state. Collection names don't change. Documents saved under an earlier `$name` that had the same collection are no longer found: [update them](#states-that-were-renamed-in-place).
- **A workflow state can't be named `inbox` or `outgoingmessages`**, in any case, which are the bus' own collections. `provision()` and `initialize()` throw `WorkflowStateNameReserved`. [Rename it](#states-with-a-reserved-name) before you upgrade.

## @node-ts/bus-postgres

- **State that was saved elsewhere since it was read throws `WorkflowStateVersionConflict`**, which `@node-ts/bus-core` exports, instead of `WorkflowStateNotFound`. The message is retried as before.
- **The schema, tables and indexes are created by `bus provision`, not `initialize()`.** The service now needs only `USAGE` on the schema and `SELECT`, `INSERT` and `UPDATE` on its tables (and `DELETE` on `outgoing_messages` and `inbox`).
- **A workflow is only found by a value of the same type as the field in its state.** A number and the string of its digits, or `true` and `'true'`, used to match each other. The lookup's type now tells you where to convert one.
- **An `outgoing_messages` table is provisioned** in the configured schema, which holds messages sent with `deliverAfter` or `deliverAt`. Delayed delivery needs Postgres 9.5 or later. If you drop the schema without `cascade`, for example in tests, drop this table first.
- **An `inbox` table is provisioned** in the configured schema, which records the messages each endpoint has handled with `withOutbox()`, so a copy of one is skipped. The service needs `SELECT`, `INSERT` and `DELETE` on it. `initialize()` checks it exists, like the other tables, so run `bus provision` before starting a service on this version. If you drop the schema without `cascade`, drop it too.

- **Index names longer than 63 bytes are shortened with a hash**, so they no longer truncate to the same name. Nothing is dropped or renamed: names that fit are unchanged, and an index 1.x created under its truncated name is reused. If 1.x skipped an index because its truncated name collided with another, provisioning creates it. That `CREATE INDEX` blocks writes to the table while it builds, so on a large table you may want to create it yourself first with `CREATE INDEX CONCURRENTLY`, using the name and definition that `bus provision --dry-run --json` lists.

- **Workflow state lookups also match the state's `$name`.** Workflow states whose table names collide (the same first 63 bytes once invalid characters are stripped, or names that differ only in stripped characters) shared a table and could read each other's state. Table names don't change. Rows saved under an earlier `$name` that had the same table are no longer found: [update them](#states-that-were-renamed-in-place).

- **A workflow state can't have the name of one of the bus' own tables or indexes**, such as `inbox`. `provision()` and `initialize()` throw `WorkflowStateNameReserved`. [Rename it](#states-with-a-reserved-name) before you upgrade.

## @node-ts/bus-sqs

- **`autoProvision` is removed.** Queues, topics, subscriptions and the queue policy are created by `bus provision`, or at startup with `withAutoProvision()`, never by default. Remove `autoProvision: false`. If you relied on the default, see "A bus creates nothing when it starts" above. The queue policy is only set by provisioning, and a publish no longer creates its topic unless the bus is configured with `withAutoProvision()`.
- **`initialize()` checks what the bus receives through**: the queues (`sqs:GetQueueUrl`) and the subscription to each handled topic (`sns:ListSubscriptionsByTopic`), as it did with `autoProvision: false`, but no longer calls `sns:GetTopicAttributes`. A send-only bus checks nothing. Custom handler topics (`topicIdentifier`) are no longer created, only subscribed to, and a refusal to read their subscriptions is logged rather than failing startup.
- **A message that can't be parsed goes straight to the dead letter queue.** It used to be made visible again until the queue's redrive policy moved it, which re-read it on every poll.
- **The default `SNSClient` uses the region in `queueArn`**, not `awsRegion` or `AWS_REGION`. If `resolveTopicArn` names topics in another region, pass an `SNSClient` for that region as the third constructor argument, or sends to them fail with `Invalid parameter: TopicArn`.
- **A message without an SNS envelope is moved to the dead letter queue instead of deleted.** This applies to anything sent straight to the queue, such as an S3 notification, or delivered with raw message delivery on. Its `bus-failure` attribute has a `SnsEnvelopeMissing` error. If something regularly sends such messages to a service's queue, they now build up in the dead letter queue, so stop it, or expect alarms on that queue.
- **`messageRetentionPeriod` must be at least 60.** An explicit `0` used to be silently replaced with 14 days. Now it's passed to SQS, which rejects it (the minimum is 60 seconds). The same applies to `waitTimeSeconds: 0` and `visibilityTimeout: 0`, which now take effect.
- Messages carry `messageId` and `sentAt` as two more top-level SNS message attributes, next to `correlationId`, and the return address as `replyTo`. `replyTo` is a reserved header name, so outgoing middleware that set it now throws `TransportHeaderReserved`.
- **The return address is the queue's URL**, so a replier in another account or region can reach it. A reply from `ctx.reply()` is sent straight to it with `SendMessage` rather than through SNS. The replying service needs `sqs:SendMessage` on the queues of the services it replies to, and a requester in another account needs a `queuePolicy` that allows it, which must also keep the statement that lets SNS topics send to the queue, since it replaces the default policy. A return address that isn't a standard SQS queue's name or URL fails the request with `ReturnAddressInvalid`. The sender of a request chooses its return address, so limit `sqs:SendMessage` to the queues or accounts the service replies to.
- **`maxReceiveCount` defaults to 15, up from 10.** The bus' recoverability policy now dead-letters failed messages itself, with their failure metadata, so the queue's redrive policy is only a backstop for messages that crash the process. Existing queues get the new value when they're provisioned. If you set `maxReceiveCount`, keep it above your policy's `maxAttempts`, or SQS dead-letters messages first, without failure metadata.
- **Messages with no handler take capacity while they're retried.** With the default policy each one is received about 10 times, so 20 a second cost about as many receives as 200 handled messages a second, and a service with little to spare falls behind. They also count towards a standard queue's limit of about 120,000 messages in flight, which about 49 a second reach. At the limit SQS returns no new messages, without an error. Remove subscriptions to busy topics the service doesn't handle before you upgrade. If your policy retries for longer, use longer delays rather than more than 14 attempts, or the queue's redrive policy moves the message first.
- **On your own FIFO queues, a message with no handler blocks its message group** until it's dead-lettered, about 41 minutes with the default policy, and several in a group add up. It used to be deleted at once. [Discard by name](https://node-ts.github.io/bus/guide/recoverability#discarding-them) the messages the service will never handle.
- **A message over 256 KiB, with its attributes, is refused with `MessageNotSendable` before it's sent.** That's what SNS accepts by default. If you've raised the `MaximumMessageSize` of your topics, set the transport's new `maxMessageSize` to the same number of bytes, up to 1,048,576, or larger messages that were sent before are refused.
- **The default SQS client uses the endpoint your environment sets for every request.** Requests for a queue used to go to the public AWS endpoint even with `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_SQS`, `AWS_USE_FIPS_ENDPOINT` or `AWS_USE_DUALSTACK_ENDPOINT` set. If a service sets one, check that its network and IAM policies allow that endpoint. An `SQSClient` you pass in sends its requests where it did before.
- `SqsTransport.queueUrl` and `deadLetterQueueUrl` can only be read, and their type is `string | undefined`. They're set once the bus is initialized or provisioned, and stay `undefined` if it only sends.
- `SqsTransport` takes `SQSClient`/`SNSClient` from `@aws-sdk/client-sqs`/`client-sns` 3.1142.0 or a later 3.x release. Upgrade your own copies if you pass clients in.

<a id="rabbitmq"></a>

## @node-ts/bus-rabbitmq

- **Breaking: set `queueType: 'classic'` in the `RabbitMqTransportConfiguration` of every service you upgrade**, since queues are quorum queues by default and RabbitMQ can't change the type of a queue. The service keeps its queue and the messages in it, and instances of 1.x can use the queue at the same time. Without it, provisioning throws `RabbitMqQueueMismatch` and changes nothing.
- **To use quorum queues, or if your virtual host's default queue type is quorum**, [move to a queue with a new name](https://node-ts.github.io/bus/transports/rabbitmq#moving-to-a-new-queue).
- **A new service that shares its dead letter queue with one on 1.x** must [let 1.x create it](https://node-ts.github.io/bus/transports/rabbitmq#shared-dead-letter-queues).
- **On RabbitMQ 3.13, [raise the broker's file handle limit](https://node-ts.github.io/bus/transports/rabbitmq#on-rabbitmq-3-13)** before you use quorum queues.
- **RabbitMQ 3.13 and 4.x are supported.**
- **A message that can't be parsed goes straight to the dead letter queue** and is acked. It used to be left unacked, which held a prefetch slot until the connection closed.
- **The topology is declared by `bus provision`, not `initialize()`.** The service now needs no `configure` permission: `write` on `amq.default` and its messages' exchanges, and `read` on its service, dead letter and retry queues (only the service queue before RabbitMQ 4.3.1, whose passive declares need no permission). Before the first send to an exchange or retry queue, the transport checks it exists with a passive declare, unless `withResourceVerification(false)` is set, and a send to a missing exchange throws `ResourcesNotProvisioned`. A check the broker refuses throws `RabbitMqResourceCheckRefused`.
- **A send-only bus no longer declares queues**, only the exchanges of its messages, and a bus configured with `asScheduler()` declares nothing. Delete queues a send-only service no longer needs.
- **`maxRetries` and `DEFAULT_MAX_RETRIES` are removed.** The bus' recoverability policy decides when a message is out of attempts: use `defaultRecoverability({ maxAttempts })`, which is 10 by default.
- **Retries now wait for the delay the bus' recoverability policy chooses**, using 14 new durable `<queue>-retry-<n>ms` queues, one for each power of four from 64 to 2³² milliseconds, which are provisioned with the service queue. A message can wait up to four times its delay. Messages returned by 1.x keep their attempt count.
- **Every message from a bus that receives messages has the AMQP `replyTo` property set** to its queue name, the return address that `ctx.reply()` sends replies to through the default exchange. A consumer that isn't on @node-ts/bus and answers messages that have a `replyTo`, such as a listener that returns a value, now sends its answer to the bus' queue, where it ends up in the dead letter queue unless the bus handles it. Stop such consumers from replying, or have the bus' outgoing middleware delete `context.attributes.replyTo` for the messages they receive.
- **The AMQP `messageId` property is now the bus' `messageId`**, so it's the same for every message sent with the same id, rather than a new UUID per publish. `sentAt` is carried in a `sentAt` header.
- **Messages are persistent by default**, so they survive a broker restart. Your queues don't change. Set `persistentMessages: false` to keep sending transient messages.
- **A send resolves once RabbitMQ confirms it has the message**, so it takes a round trip to the broker. If you send many messages outside a handler, send them together with `Promise.all` rather than awaiting each one.
- **A send waits while RabbitMQ has a memory or disk alarm**, as it already did while reconnecting. It used to resolve straight away. `dispose()` waits too, for what handlers sent. Use `withOutbox()` if your code can't wait.
- **A message can have at most 56 KB of headers, its attributes included.** It was 64 KB, but a message close to that couldn't be retried or dead-lettered, and was handled again without end. Put large data in the message itself. If an older message has too many headers to copy, its own native headers are left out, and named in `droppedHeaders` on the dead letter. `droppedHeaders` and `deadLetterPending` are now reserved header names, so outgoing middleware that sets them throws `TransportHeaderReserved`.
- **A send can reject with `RabbitMqMessageNotConfirmed`**, when RabbitMQ refuses the message, or when the bus is disposed before RabbitMQ confirms it. Its `mayArrive` says whether the message may be delivered anyway. With `withAutoProvision()`, a message the service handles itself rejects with `RabbitMqTopologyRefused` while RabbitMQ refuses to declare the service's queues again, such as after one was recreated with other arguments.
- **A reply to a queue that doesn't exist throws `EndpointNotFound`**, so the default recoverability policy dead-letters the request. The reply used to be dropped.
- **Copies of retried and dead-lettered messages are always persistent**, and no longer have the `userId` and `expiration` properties of the original.
- **A message that can't be dead-lettered waits in a retry queue and is tried again every 30 seconds**, such as when the dead letter queue is missing or full. It used to be lost. The error log names the queue. Check that every service's dead letter queue exists, and that no service queue has `x-overflow` set to `reject-publish`, since RabbitMQ drops a waiting message if the service queue is full when it comes back. Until every instance of a service is upgraded, the older ones handle such a message again.
- `amqplib` is now version 2.2. It ships its own types, so remove `@types/amqplib`. `heartbeat=0` in a connection string now disables heartbeats.

<a id="redis"></a>

## @node-ts/bus-redis

- **It's a new transport on Redis Streams**, replacing the 0.x Redis lists transport from the `node-ts/bus-redis` repository: 0.1.8 (npm's `latest`, for bus-core 1.x, configured with `new RedisTransport({ queueName, connectionString })`), and 0.1.1–0.1.7 and 0.1.9 (the `0.x` tag, for bus-core 0.6, loaded as the inversify `BusRedisModule`). Pass `new RedisTransport({ queueName, connection: { url } })` to `withTransport()`: `connectionString` is now `connection.url`, and inversify isn't used. It needs Redis 7.0+ or Valkey 7.2+, and `redis` (node-redis) 6 as a peer dependency.
- **`maxRetries` and `DEFAULT_MAX_RETRIES` are removed**: use the bus' recoverability policy, `defaultRecoverability({ maxAttempts })`, which is 10 by default. The `Connection` type, an ioredis client, is removed too: the type of the `connection` option is `RedisConnectionOptions`. `visibilityTimeout` is now `visibilityTimeoutMs`, `subscriptionsKeyPrefix` is now `keyPrefix`, and `withScheduler` is removed.
- **Messages in 0.x queues aren't moved**, and the two versions can't send each other messages. Drain the old queues, then provision and deploy every service that exchanges messages together. See [Migrating from @node-ts/bus-redis 0.x](https://node-ts.github.io/bus/transports/redis#migrating-from-node-ts-bus-redis-0-x).

## @node-ts/bus-sqs-lambda

- **The receiver applies the bus' recoverability policy.** A record that's retried has its visibility timeout set to the policy's delay, rather than waiting out the queue's visibility timeout, and a record that's dead-lettered, by the policy or `failMessage()`, is moved to the dead letter queue with its failure metadata and reported to Lambda as handled.
- **Partial batch failures are opt-in.** Pass `new BusSqsLambdaReceiver({ reportBatchItemFailures: true })` and enable `ReportBatchItemFailures` on the event source mapping to retry only the failed records. Without it, a failure still fails the invocation, but the records that were handled are deleted first, so they aren't handled again. This needs `sqs:DeleteMessage` on the transport's queue, which must be the Lambda's source queue.
- **A record that can't be read no longer fails the whole batch.** The other records are handled, and only that one is delivered again, until the queue's redrive policy moves it to the dead letter queue. Its error is an `UnreadableSqsRecord`, with why as its `cause`: a `SnsEnvelopeMissing` or `ReceivedMessageInvalid`. If you wrap or extend `BusSqsLambdaReceiver`, `receive()` no longer throws for such a record: it returns a message with a `readError` and a placeholder `domainMessage`, named `@node-ts/bus-sqs-lambda/unreadable-record`. Check `readError` before using the message's own fields, and keep it if you copy the message, or the bus treats the record as one without a handler, and deletes it if you discard those.
- **A record with no handler now fails.** It used to count as handled, so Lambda deleted it. Now it's retried until the policy dead-letters it: with `reportBatchItemFailures` it's reported as a failed record, and without it the invocation fails, after deleting the records that were handled. Expect more failed invocations from [leftover subscriptions](https://node-ts.github.io/bus/guide/recoverability#leftover-subscriptions). On a FIFO queue it holds up its message group meanwhile, and without `reportBatchItemFailures` the later records of the group in its batch are handled again each time, 10 times by default. SQS dead-letters them too if `maxReceiveCount` is below the policy's attempts. See [the ways to avoid it](https://node-ts.github.io/bus/transports/sqs-lambda#partial-batch-failures).
- The `aws-lambda` CLI is no longer a dependency. Install `@types/aws-lambda` yourself if you use the typings.

## @node-ts/bus-test

- **The package ships compiled JavaScript from `dist`** instead of its TypeScript source. If you added `@node-ts/bus-test` to jest's `transformIgnorePatterns` exceptions so ts-jest would compile it, you can remove that. Import `transportTests` and the test messages from the package root, since paths such as `@node-ts/bus-test/src/...` no longer exist.
- **`@node-ts/bus-core` is a peer dependency.** Install it next to `@node-ts/bus-test` (your transport already needs it). `typescript` is no longer installed with the suite, so add it to your own dev dependencies if you relied on getting it through the suite.
- **The suites pass `@node-ts/bus-test`'s own generated message types (exported as `messageTypes`) to their buses.** Any other bus your tests build needs `withMessageTypes()` with its own fixtures' types if they have fields JSON can't restore, and a transport instance of its own.
- **The suites provision their buses with `bus.provision()`, then initialize them without provisioning.** A transport or persistence that needs resources must implement `provision()`, and its `initialize()` must create nothing.
- **The suites check what your adapter logs**: no message body, attribute, return address or workflow state, at any level. `workflowStateRoundTripTests` also checks that saving stale state throws `WorkflowStateVersionConflict`.
- **`transportTests` checks recoverability**: `failedAttempts` counts up on each delivery, a message is dead-lettered at the suite policy's `maxAttempts` of 5, an unrecoverable error is dead-lettered on its first failure, and every dead-lettered message has `bus-failure` metadata. `readAllFromDeadLetterQueue` must return each message's `failure`, read with `fromFailureHeader()`, and wait until a message has been dead-lettered.
- **`transportTests` checks unparseable messages, missing subscriptions and retry delays**: a message whose body can't be parsed is dead-lettered the first time it's read, `initialize()` throws `ResourcesNotProvisioned` for a message whose topic doesn't exist or whose subscription is missing, including after a dry run, a retry waits for its delay, and the bus can be disposed twice. If the broker has no way to ask for a queue's subscriptions, pass `{ checksSubscriptions: false }` as the last argument, and if the transport keeps message objects without parsing them, `{ parsesMessages: false }`.
- **`workflowStateRoundTripTests` checks lookups by value and type**, and `inboxTests` that messages whose id isn't a string are all handled.
- **`transportTests` checks messages with no handler**: one sent with `sendToAddress()` must reach the bus, be retried, and be dead-lettered with a `HandlerNotRegistered` failure. A transport that filters out or deletes messages without a handler now fails the suite.
- **`transportTests` checks replies**: the transport must implement `sendToAddress()`, a message sent to its own return address arrives with its attributes, including `replyTo`, without a subscription, and a reply from `ctx.reply()` reaches the requester with its correlation id and sticky attributes.
- **`transportTests` checks `messageId` and `sentAt`**: a message arrives with both, a `messageId` the caller passes is kept, and both are the same on every retry and in the dead letter queue. `readAllFromDeadLetterQueue` must return them in each message's attributes.
- **The suite checks that messages survive a round trip with their types restored**: class instances several levels deep, Dates, Maps, Sets, bigints, optional and null fields, and attributes. It uses generated message types, so serialize and deserialize message bodies with `coreDependencies.messageSerializer` in your transport rather than calling `JSON.stringify`/`JSON.parse` on them yourself.

## Changes since 2.0

Until 14 January 2027, minor versions of 2.x can have breaking changes to APIs, types and defaults. They're listed here, by version.

### 2.5

Nothing that's stored or sent has changed, so instances of 2.4 and 2.5 can run side by side. The adapters released with 2.0 to 2.4 work with `@node-ts/bus-core` 2.5, and newer ones with an older `@node-ts/bus-core`.

#### Custom transports need two more methods

`sendToAddress()` and `assertSendable()` were optional on `Transport`. Every transport from `@node-ts` has had both since 2.0. If yours lacks one, it no longer compiles, and `Bus.configure().build()` throws `TransportMethodsMissing`, which names it. Nothing has been connected to or read by then, so instances of the old version go on working.

- `sendToAddress(address, message, attributes, sendOptions)` sends a message straight to the queue at an address, for `ctx.reply()`. Throw `EndpointNotFound` if there's no queue there.
- `assertSendable({ message, attributes, headers, destination })` throws for a message that the broker would always refuse. Otherwise such a message can be stored, and tried again for ever. The simplest way is to call the function that writes the headers for your sends. Leave it empty if there's nothing the broker refuses.

[Custom transports](https://node-ts.github.io/bus/transports/custom) has an example of both. `TransportReplyNotSupported`, which `ctx.reply()` threw without `sendToAddress()`, is removed, so delete it where you import it, and from your recoverability policies and `instanceof` checks: in JavaScript, or a build that doesn't check types, one left there is `undefined`, which throws, so a message that fails is dead-lettered without a retry.

#### Handler contexts always have `signal` and `addTelemetryFields()`

`signal` and `addTelemetryFields()` are no longer optional on `HandlerContext` and `WorkflowContext`, nor is `onSettled()` on `IncomingContext` and `HandlerInvocationContext`. The bus always set them, so this only changes types:

- Handlers and middleware can drop their checks: `ctx.addTelemetryFields({ orderId })` rather than `ctx.addTelemetryFields?.({ orderId })`, and `ctx.signal` rather than `ctx.signal ?? null`. What you leave as it is still compiles.
- A fake context that you wrote out in a test no longer compiles without them. Use `handlerContext()`, or `workflowContext()` for a workflow, which have them already, and pass it the members you replace, such as `handlerContext({ correlationId: '1' })`.
- For a fake `IncomingContext`, keep the recorder, `const recorder = handlerContext()`, spread it, add `onSettled: () => undefined` to the members of your own, and assert on `recorder`: `messageFailed`, `messageReturned` and `telemetryFields` on the copy stay as they were when you made it.

#### `defaultRecoverability()` checks `unrecoverable`

It throws `UnrecoverableErrorTypeInvalid` when something in the list isn't a class of error, such as the `undefined` left by a removed export or a circular import. Before, a service started and could dead-letter each failed message without a retry. Remove or fix the entry that the error names.

#### Handlers can't end the bus' Postgres transaction

`begin`, `commit`, `rollback` and the like throw `TransactionStatementRefused` when they're run with `postgresTransaction(ctx)`, instead of ending the [outbox](https://node-ts.github.io/bus/guide/outbox)'s transaction and logging an error. So does an ORM's own `transaction()`, such as Drizzle's or Kysely's. The message then fails, even if the handler catches the error, and is retried until it's dead-lettered. You can replay it once the handler is fixed. Before you upgrade, search your logs for `The bus' transaction was ended before the bus did so`, and take that transaction out of the handler, since everything it writes is in the bus' transaction already. Savepoints still work. See [A transaction of its own](https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own).

#### Catching a refused statement on MySQL still fails the message

`mysqlTransaction(ctx)` already refused `begin`, `commit` and `rollback` with `TransactionStatementRefused`. A handler that caught that went on, and what it wrote was committed, even after a `rollback`. The message now fails with the error, as on Postgres. Take such a statement out of the handler, and throw an error to roll back.

## @node-ts/ddd

This package has versions of its own. 1.0 is a rewrite, which publishes with version 2 of the bus or works without it: see [upgrading from 0.2](https://node-ts.github.io/bus/ddd/upgrading).
