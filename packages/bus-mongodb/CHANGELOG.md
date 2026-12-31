# @node-ts/bus-mongodb

## 2.5.0

### Patch Changes

- d866575: `initialize()` of a bus with `withOutbox()` or `withSchedule()` no longer accepts the inbox's unique index while MongoDB is still building it, when copies of a message could both be handled (#523). It throws `ResourcesNotProvisioned`. `bus provision` waits for the build. The check, and the one for the index on workflow keys, now reads from the primary if there is one, whatever the client's read preference is.
- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

## 2.4.0

### Minor Changes

- 338f264: Store workflows that are started by a key (#518). The collection of each one gets a unique index on `key`, which `bus provision` adds, to a collection that's in use too. Other collections stay as they are. `initialize()` now also checks an index's `partialFilterExpression` where the bus needs one. [Workflow keys](https://node-ts.github.io/bus/persistence/mongodb#workflow-keys) has the details.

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

### Patch Changes

- c0a2a99: A process whose bus is disposed while MongoDB doesn't answer ends sooner (#383). With a transaction open, it stayed for a minute or more. Now it ends within about a second of the bus' time to close, unless the driver is making a connection at that moment, which it gives up on after 30 seconds. To shorten that, set `connectTimeoutMS` in the connection string, such as `connectTimeoutMS=5000`, or call `process.exit()` after `dispose()`.
- 74d4634: The README links to [recurring messages](https://node-ts.github.io/bus/guide/recurring-messages), which `MongodbPersistence` supports. `ReplicaSetRequired` also says that `withSchedule()` needs a replica set or a sharded cluster (#385).

## 2.1.0

### Minor Changes

- 888bf79: Park stored messages that can't be sent (#410). With `withDelayedDelivery({ parkAfterRefusals: 300 })`, the bus stops trying to send a delayed or outbox message once its transport has refused it that often, because its queue doesn't exist, it's too large or its address isn't one the transport sends to. The message is kept with its error, and an outage never parks one. List, replay and remove them with `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()`, or with `bus failed` from `@node-ts/bus-cli`.

  It's off by default. On Postgres it needs a new column: set it, run `bus provision` with that configuration, and then start the service with it. `initialize()` fails if the column is missing, the persistence can't park messages, or the bus is send-only or has a receiver, so it never sends them. Buses on 2.0 can share the database.

### Patch Changes

- b26fcee: Released together with the other packages, without changes.
- Updated dependencies [7bef0ae]
- Updated dependencies [9eb32a3]
- Updated dependencies [6e2f087]
  - @node-ts/bus-messages@2.1.0

## 2.0.0

### Major Changes

- 8a7c3f3: **Breaking:** upgrade the `mongodb` driver from 5 to 7 or later (MongoDB server 4.4 or later). `MongodbPersistence` no longer takes a `MongoClient` from `mongodb` 5, so upgrade your own copy of the driver to match (#279).
- 8a7c3f3: **Breaking:** workflow state keys are now stored with a lossless percent-encoding (`%` → `%25`, `$` → `%24`, `.` → `%2E`) at every depth, replacing the old `__` scheme that corrupted keys containing `__`. This version doesn't find workflow state saved by 1.x, and 1.x doesn't find this version's, so a service with workflows can't run both at once: **stop every 1.x instance first**. The [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md#node-tsbus-mongodb) has the steps, with a script that converts the state. `bus provision` fails with an index conflict until that's done.

  Indexes now match the queries (`{ id, version }` and `data.<mapsTo>` for each mapping), and startup no longer drops indexes you added yourself (#282).

- 8a7c3f3: **Breaking:** Node.js 24 is now the minimum supported runtime (`engines.node >=24`). The packages are compiled against `@tsconfig/node24` (ES2024), and their dependencies have been upgraded to current versions (#279).

  Every `@node-ts/bus` package is released as 2.0.0, and the adapters now peer on `@node-ts/bus-core` `^2.0.0`, so upgrade them together. See the [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md).

### Minor Changes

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

- 8362a5d: **Breaking:** each package now has an `exports` map, so only the package root can be imported. Deep imports such as `@node-ts/bus-core/dist/...` now fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`, so import from the package root instead (see [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md)). Each package also ships an ES module entry for `import`, with its own types, next to the CommonJS entry for `require`. The ES module entry re-exports the CommonJS build, so an app that uses both gets the same classes and singletons (#246).
- fda2f74: Every bus is now isolated from other buses in the same process (#299).

  - **Breaking:** a bus used inside another bus' handler no longer inherits the `correlationId` and sticky attributes of the message being handled, and its `failMessage()` and `returnMessage()` throw `FailMessageOutsideHandlingContext` / `ReturnMessageOutsideHandlingContext` instead of acting on the other bus' message through its own transport. Each bus has its own handling and lifecycle context, and `messageHandlingContext` is no longer exported: use `bus.getHandlingContext()` to read the message a bus is handling.
  - **Breaking:** a transport instance can only be used by one bus, since it holds one queue and one connection. `build()` throws the new `TransportAlreadyInUse` for a transport another bus uses.
  - **Breaking:** serializers and persistence can be shared by several buses. `Serializer.deserialize` and `toClass` take the bus' message types as an optional last argument, and `JsonSerializer` holds no state. Persistence adapters store and return plain JSON values, and the bus restores workflow state with its own serializer and message types, so `@node-ts/bus-postgres` and `@node-ts/bus-mongodb` no longer use `coreDependencies.serializer`. A shared persistence is disposed when the last bus that uses it is disposed.
  - **Breaking:** `defaultLoggerFactory` is replaced by `createDefaultLoggerFactory()`, so each bus has its own logger cache.
  - Generated message types are given to each bus with `Bus.configure().withMessageTypes(...messageTypes)`, which takes the `messageTypes` export of one or more generated files and can be called more than once. `mergeMessageTypes()` merges several the way the bus does.
  - `@node-ts/bus-test` exports its fixtures' generated `messageTypes`, which its suites pass to their buses.

- d8472fd: Support version 8 of the `mongodb` driver, next to 7.9.1 or later (#451). `npm i @node-ts/bus-mongodb` installs 8, or shares the copy of an application that already has 7.9.1 or later. An application on an earlier version gets a second copy until it upgrades, and so can one that uses pnpm, Yarn 1 or Mongoose: the [installation docs](https://node-ts.github.io/bus/persistence/mongodb#installation) say how to keep one. A client from another copy of the driver no longer makes a concurrent copy of a message fail instead of waiting, or conflicts throw the driver's error instead of `WorkflowStateVersionConflict` or `TransactionRolledBack`.
- 93e150d: `MongodbPersistence` supports the transactional outbox and its inbox (#323), on a replica set or a sharded cluster.

  - `beginTransaction()` handles each message in a transaction in a `ClientSession`, which reads one snapshot and is committed with majority write concern, retrying a commit whose result is unknown as `withTransaction()` does. It's started on the server before any handler runs, so the handlers of a message can use the session at once. Workflow state, outgoing messages and the inbox record are written in it. A commit of a transaction MongoDB had already aborted, because an operation in it failed (even one a handler caught), it conflicted with another transaction, it ran longer than `transactionLifetimeLimitSeconds` or the replica set failed over, throws `TransactionRolledBack` with the reason `aborted-by-database`, so the message is retried. Load-balanced mode isn't supported with `withOutbox()`.
  - `mongoSession(ctx)` returns the session, so handlers write their own data in the transaction with `{ session: mongoSession(ctx) }`. It throws `TransactionNotActive` outside a unit of work, or once the transaction has ended. `mongoTestSession(session)` puts a fake session on a test context.
  - The inbox is an `inbox` collection with a unique index on `{ endpoint, messageId }` and a TTL index on `processedAt` that removes records after the inbox's 7-day retention. MongoDB fails a write that conflicts with another open transaction rather than waiting, so a copy of a message being handled starts its transaction again until the first copy's ends, then is skipped if it was committed. `removeIncomingMessagesBefore()` still removes a batch, catching records the TTL monitor hasn't removed yet.
  - `provision()` creates the `inbox` collection and its indexes, its runtime privileges include `find`, `insert`, `update`, `remove` and `listIndexes` on it, and `initialize()` throws `ResourcesNotProvisioned` until it exists with its `unique` and TTL options, so run `bus provision` before starting a service.
  - A bus configured with `withOutbox()` throws `ReplicaSetRequired` from `initialize()` when the server is standalone, since MongoDB only runs transactions on a replica set.
  - bus-core: `PersistenceInitializationOptions` has a new `outbox` flag, set when the bus is configured with `withOutbox()`, so a persistence can check at startup that it can run transactions. `INBOX_RETENTION_MS` is exported, so a persistence can expire inbox records itself.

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

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 97b5d6f: Drop the `uuid` dependency. Correlation, workflow and message ids now come from Node's built-in `crypto.randomUUID()`, which also produces v4 UUIDs (#247).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- a35e050: **Breaking:** no log at any level holds a message's body, attributes, sticky attributes, return address or raw broker message, or a workflow's state (#444). Logs have the message's name, its id, how many attempts failed and the error instead. Update anything that reads those logs.

  - A message that isn't JSON, or is JSON but not an object, fails with the new `ReceivedMessageInvalid`, which doesn't quote it as the `SyntaxError` before it did. A body of `null` is dead-lettered on every transport.
  - Postgres' errors no longer hold what it quoted from a message or workflow state that it couldn't store, such as a row that a constraint of yours refuses. They still name the constraint and table.
  - `transportTests` and `workflowStateRoundTripTests` in `@node-ts/bus-test` check what your adapter logs.

- 0a0270e: Require `mongodb` 7.9.1 or later, which fixes GHSA-qmhq-mh7j-xr7c (critical: `mongodb+srv` lookups could redirect the driver to another domain), GHSA-77w5-j825-v4qm (high: `timeoutMS` could expose other operations' replies) and GHSA-c5cf-gf4q-92vj (moderate: OIDC tokens could be sent to hosts that aren't allowed), plus CVE-2026-129930 (connection string credentials could appear in errors and logs) and CVE-2026-129929 (NUL characters in `PLAIN` credentials could change the identity used to authenticate). If you pass your own `MongoClient`, upgrade your copy of the driver to match. The driver ignores `timeoutMS` since 7.8.0, so operations that relied on it have no time limit: use `serverSelectionTimeoutMS`, `waitQueueTimeoutMS` and `socketTimeoutMS` in your connection string instead. To limit a single operation on the server, use `maxTimeMS`.
- 031105a: **Breaking:** `PostgresPersistence` and `MongodbPersistence` refuse a workflow state that would be stored in one of the bus' own tables or collections, such as one named `inbox` or `Inbox` (#461). On MongoDB only its first instance was saved, and on Postgres provisioning failed with an error that didn't say why. `provision()`, including a dry run, and `initialize()` now throw the new `WorkflowStateNameReserved`, before anything is created or connected. The names of the tables of `PostgresTransport` are reserved too, whichever transport the bus uses. Names such as `my-app/inbox` aren't affected. See `MIGRATING.md` for the names, and what to do with state that 1.x stored under one.
- 437aa03: **Breaking:** two workflows can no longer share a state class, or have states with the same `$name` (#457). They found and changed each other's instances, and with `withOutbox()` neither finished when both handled a message. `provision()` and `initialize()` now throw `WorkflowNameAlreadyRegistered` for class workflows too, before anything is created or connected. The error names both workflows, with the messages they handle in case the class names were minified, and the `$name`. See `MIGRATING.md` for how to find them and what to do about running workflows.

  **Breaking:** the `$name` of a workflow state must be a field, such as `readonly $name = 'my-app/order-state'`, or set in the constructor. A getter, accessor or prototype property compiles, but isn't saved with the state, so messages didn't find its instances. `defineWorkflow()`, and `provision()` or `initialize()` for a class workflow, now throw the new `WorkflowStateNameNotField`, before any message is received.

  `MongodbPersistence` no longer finds the state of another workflow whose `$name` differs only in case or in removed characters, such as `@acme/orders` and `acme/orders`, which share a collection.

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
