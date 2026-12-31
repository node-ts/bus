# @node-ts/bus-test

## 2.5.0

### Minor Changes

- c01fe64: `transportLeaseTests` checks that a handler that outlasts its lease and then fails neither dead-letters nor retries a message that was delivered again (#531). For a transport without `deadLetters`, pass `{ listsDeadLetters: false }` as the last argument, which skips the check of the dead letter.
- 2394a2b: `deadLetterTests` takes `isAlwaysIncomplete`, for a transport whose broker never says for certain that a queue is empty. `transportConnectionTests` takes `leavesFrozenConnections`, for a client that leaves a connection to a broker that stopped answering to the operating system. `transportTests` accepts `ReturnAddressInvalid` for a reply to an address that can't be a queue.

### Patch Changes

- d22bd94: `deadLetterTests` checks that three services that dead-letter the same events each keep their own (#349).
- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

## 2.4.0

### Minor Changes

- 338f264: Add `workflowKeyTests()`, which checks a persistence that implements `insertWorkflowState()`: that a key never has two workflow instances, however many messages start it at once, with and without `withOutbox()`, that updates keep the key, and that a start doesn't wait long for one that's held. Its `holdIndexBuild` option checks that an unfinished index is refused.

### Patch Changes

- 89295c7: `recurringMessageTests` no longer fails now and then on a slow machine, when a message is sent just after the times it counts begin or end (#519).

## 2.3.0

### Minor Changes

- 42d1523: `transportTests()` takes `reportsUnreadableMessages: true`, to check that a transport reports messages it can't read to `withWideEvents()` (#514). It's off by default.

### Patch Changes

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

- 2897310: `transportTests` checks that 50 messages sent at once each arrive once, and that when one of 10 messages handled together fails, only that one is delivered again (#384). Its bus now has a concurrency of 10.
- d2d32f3: `bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()` act on the dead letters of a service, without a script for each broker. Several services can share a dead letter queue: those of others are only counted. A replay or removal says which ids it didn't find, and whether that's because it couldn't see all dead letters. A transport of your own supports them with `deadLetters`, and `deadLetterTests` checks it.
- d22112f: Add `messageTopicTests(createTransport)`, a suite for transports with a topic or exchange for each message (`hasMessageTopics`). It checks what they do with a message whose topic wasn't provisioned (#483).
- 74d4634: Add `recurringMessageTests(createPersistence)`, a suite for persistences that support `withSchedule()` (#385). With a script that calls `runScheduledService()`, it also kills a process as it sends. `runUntilKilled()` passes what the script sent to its `onMessage`.
- c0a2a99: A message is no longer delivered again while a slow handler is still working on it (#383). On SQS, PostgreSQL and Redis, the bus renews its visibility timeout every third of it while it's being handled, for up to 5 minutes. Change that with `withMaxLeaseRenewal()`, where `0` turns it off. `ctx.signal` is aborted when the message can't be held any longer. Update the transport and `@node-ts/bus-core` together: an older one of either renews nothing.

  What changes when you upgrade:

  - **A handler that never finishes is tried again later.** With the default timeout of 30 seconds, its first retry comes after about 5.5 minutes instead of 30 seconds, and it's dead-lettered after about 55 minutes instead of 5 (on SQS, about 80 instead of 8). Give the calls it makes a timeout, or lower `withMaxLeaseRenewal()`.
  - **On SQS, the service needs `sqs:GetQueueAttributes` on its queue.** Without it, the bus logs a warning and renews nothing, as before. `bus provision --dry-run --permissions` prints the policy. The bus reads the queue's own visibility timeout with it, also when you raise that while the service runs. Restart the service after you lower it.
  - **On PostgreSQL, a pool that you share with the transport** needs more connections than the bus' concurrency, or there's none left to renew with.

  A custom transport can implement `leaseMs` and `renewLease()`, and check them with `transportLeaseTests()` from `@node-ts/bus-test`. Without them it works as it did.

## 2.1.0

### Minor Changes

- 888bf79: `scheduledMessageRoundTripTests()` also checks how a persistence parks, lists, replays and removes messages, if it implements that (#410).

### Patch Changes

- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
- Updated dependencies [7bef0ae]
- Updated dependencies [9eb32a3]
- Updated dependencies [6e2f087]
  - @node-ts/bus-messages@2.1.0

## 2.0.0

### Major Changes

- 8a7c3f3: **Breaking:** Node.js 24 is now the minimum supported runtime (`engines.node >=24`). The packages are compiled against `@tsconfig/node24` (ES2024), and their dependencies have been upgraded to current versions (#279).

  Every `@node-ts/bus` package is released as 2.0.0, and the adapters now peer on `@node-ts/bus-core` `^2.0.0`, so upgrade them together. See the [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md).

### Minor Changes

- a67d9cb: A message that keeps stopping the process that handles it, or that always outlasts the time the transport gives it, is now moved to the dead letter queue instead of being delivered again without end (#372). After 10 deliveries in a row that ended without the message being settled, the next one dead-letters it, without running middleware or handlers, with a `MessageAbandoned` in its failure. Set how many with `withAbandonedMessageLimit()`. Failures that the bus catches are still only counted by the recoverability policy.

  `RabbitMqTransport`, `PostgresTransport` and `RedisTransport` count those deliveries. A transport reports them in the new optional `TransportMessage.abandonedDeliveries`, and implements the new optional `Transport.setAside()`, so that messages that were being handled beside such a message aren't dead-lettered with it. `transportCrashTests` in `@node-ts/bus-test` tests both, as does `transportConnectionTests` with `countsAbandonedDeliveries`.

- c6dab42: **Breaking:** `@node-ts/bus-test` now ships compiled JavaScript and type declarations from `dist` instead of its TypeScript source, so it works in any jest setup without transforming `node_modules`. It has the same `exports` map as the other packages, with an ES module entry next to the CommonJS one, so only the package root can be imported (#248).

  Its dependencies are fixed too:

  - `@node-ts/bus-core` is now a peer dependency, so the suite uses your transport's copy of the bus. Install it yourself if you haven't.
  - jest is an optional peer dependency (`>=29`). The suite calls the runner's `describe`, `it` and `expect` globals.
  - `typescript`, `@types/node` and `@node-ts/code-standards` are no longer installed with it.

  The suite now checks that a sent `TestCommand` arrives as a `TestCommand` instance with its `date` restored as a `Date`, using message types generated by `@node-ts/bus-cli`. **Breaking:** a transport that parses message bodies itself instead of going through `coreDependencies.messageSerializer` now fails the suite.

  The README now documents how to run the suite against a third-party transport.

- 7a9a212: `transportTests` now sends a message with nested types through the transport and checks it arrives with its types restored: the top-level class with its getters and methods, Dates, class instances several levels deep, arrays of class instances and of Dates, a Map, a Set, optional and null fields, `$version`, and the message attributes and sticky attributes. It also checks that a `bigint` field is restored.

  The same cases are exported as `messageRoundTripTests(transport)`, and `workflowStateRoundTripTests(persistence)` checks that workflow state with nested types survives a round trip through a persistence adapter (#294).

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

- a35e050: **Breaking:** `PostgresPersistence` and `MongodbPersistence` throw `WorkflowStateVersionConflict` from `@node-ts/bus-core` for workflow state that was saved elsewhere since it was read, instead of a `WorkflowStateNotFound` of their own (#444). The message is retried as before, and the conflict is logged once. With `withOutbox()`, `MongodbPersistence` also throws it when another open transaction has saved the state, with the driver's error as its `cause`. `workflowStateRoundTripTests` checks that a persistence throws it.
- 68a4069: Replies that are stored to send later, by the transactional outbox, are sent separately from other stored messages (#402), so replies that can't be delivered, such as to a queue that doesn't exist or can't be reached, never pause or hold up messages sent with `deliverAfter` or `deliverAt`, or by the outbox. A stored reply that fails to send is kept and tried again each time its lease ends, up to 5 minutes apart, and doesn't pause other replies. Failures are logged as one warning a minute at most, with how many there were, or as one error a minute for replies to addresses the transport doesn't send to. After a transaction is committed, replies are sent once the other messages are sent and deleted from the store, so one that fails or hangs doesn't hold them back, or have them sent again if the process stops.

  A stored message of any kind that's sent after its 10 second timeout is deleted, rather than sent again each time its lease ends.

  - `Persistence.claimDueOutgoingMessages` takes `ClaimOutgoingMessagesOptions`, `{ limit, leaseMs, maxLeaseMs, replies, now }`. `replies` is `true` to claim only replies and `false` to claim only sends and publishes.
  - `PostgresPersistence` and `MongodbPersistence` provision an index for claiming each kind.
  - `scheduledMessageRoundTripTests` checks that each kind of message is claimed separately.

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

### Patch Changes

- 674720e: Workflows can be declared with plain functions using `defineWorkflow(State)`, as an alternative to a class that extends `Workflow` (#302). `.startedBy(Message, handler)`, `.when(Message, handler)` and `.when(Message, { lookup, mapsTo }, handler)` add handlers that get the message, the read-only state and a `WorkflowContext`: the handler context plus the message's `attributes`, `complete()` and `discard()`. Message types and `mapsTo` keys are type checked, and so is the returned state: fields of the wrong type, and fields at any depth that aren't in the state, don't compile, except in a handler declared with a type annotation, which is checked against its annotation (see the workflows guide). Pass the result to `withWorkflow()`, alongside class workflows in the same call or instead of them; it's persisted, retried and checked for message types the same way and needs no container. To unit test a handler, get it with `workflow.startedByHandler(Message)` or `workflow.whenHandler(Message)` and call it with a context from the new `workflowContext()` helper.

  Workflow handlers of either style can return a copy of the state (`{ ...state, orderId }`): the bus now always keeps the `$workflowId`, `$version` and `$name` it manages, whatever a handler returns for them.

  bus-test's `workflowStateRoundTripTests` now also round trips the state of a workflow declared with `defineWorkflow`.

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 97b5d6f: Drop the `uuid` dependency. Correlation, workflow and message ids now come from Node's built-in `crypto.randomUUID()`, which also produces v4 UUIDs (#247).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- aa7096b: Tell transports how long the bus waits for a stored message to be sent (#368). `TransportSendOptions` has a new optional `timeoutMs`, which the bus sets when it sends a message it has stored: one sent from a handler or `bus.transaction()` with `withOutbox()`, or one sent with `deliverAfter` or `deliverAt`. It sends such a message again if the send fails or takes longer, so a transport that holds messages back, such as while it reconnects, must reject within that time and not send the message afterwards, or it's sent twice. For any other message `timeoutMs` isn't set, and the transport should wait for as long as it takes.

  `outboxTests()` in `@node-ts/bus-test` checks that a message stored with a lease isn't claimed until the lease ends.

- 809e88a: `transportTests` checks that a transport returns a new `TransportMessage` for each delivery, including each retry (#353). A custom transport that hands out the same object again fails the suite.
- bc50d05: A workflow's `lookup` must give a string, number, bigint, boolean or Date, and finds the workflows whose field has the same value and type, on every persistence (#423).

  - A Date or bigint now finds the field it was saved in, which holds its ISO string or digits.
  - A message with any other type of value, such as an array or an object, finds no workflow. The bus logs a warning and ignores it for that workflow.

  **Breaking:**

  - The compiler checks that a `lookup` returns the type of the field it maps to. Convert it in the lookup if it doesn't, e.g. `String(message.orderNumber)`.
  - `PostgresPersistence` no longer finds a string by a number with the same digits, or the other way round.

  See MIGRATING.md.

- fb4ede6: A workflow message whose lookup returns no value (`undefined`, `null` or `''`) now finds no workflow instance on every persistence, as it already did with `InMemoryPersistence` (#336). `MongodbPersistence` used to hand it to every running instance whose mapped field was missing, null or empty, and `PostgresPersistence` to every one whose field was an empty string. The bus now checks for a value itself, before it asks the persistence, and `0` and `false` count as values, which `InMemoryPersistence` used to treat as missing.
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
