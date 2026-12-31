# @node-ts/bus-postgres

## 2.5.0

### Minor Changes

- 2e6adfa: **Breaking:** a handler can no longer end the transaction of `withOutbox()` (#494). Until now the bus only logged an error, and what the handler had written stayed if the message then failed.

  - `postgresTransaction(ctx)` refuses `begin`, `start transaction`, `commit`, `end`, `rollback`, `abort` and `prepare transaction` with `TransactionStatementRefused`, before they run, and so an ORM's own `transaction()`, such as Drizzle's or Kysely's. The message fails, and nothing it wrote or sent is kept, even if the handler catches the error. Take that transaction out: everything a handler writes is in the bus' transaction already. Savepoints still work.
  - If a statement that couldn't be refused ends the transaction, the message fails with `TransactionEndedEarly` and is retried. [A transaction of its own](https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own) has the few cases that the bus can't tell.

  The same goes for the work of `bus.transaction()`, and for `postgresTestTransaction()`. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md#changes-since-20).

### Patch Changes

- d866575: Fixed cases where a pool shared with the application made the persistence or transport lose data without an error (#523):

  - If the application left a transaction open on a connection, workflows weren't found, and saved state, stored messages and messages sent through the transport were lost with it. The bus now rolls that transaction back first, and logs a warning. In a pool with `max: 1`, or one that doesn't say how many connections it has, it leaves the transaction as it is and logs a warning once, so transactions that the application or its tests run with `pool.query()` work as before. In a pool with more connections, which `pg` doesn't support that with, such a transaction is rolled back too, if the bus gets its connection: use a client from `pool.connect()`, or in tests, `max: 1`.
  - Type parsers that the application sets on `pg`, such as ones that return JSON or times as text, no longer change what the bus reads. `pg-native` still uses them.
  - A connection that's read-only after a failover isn't used again for the next message, so the pool can connect to the new primary.
  - The bus logs an error as it starts if the application runs `set client_encoding` on the pool's connections with an encoding other than UTF-8. Postgres then stores anything but ASCII as other text, which only connections with the same setting read back as it was. Don't only remove the setting: [Text encoding](https://node-ts.github.io/bus/persistence/postgres#client-encoding) says how to repair what's stored first. From 3.0, the bus won't start with it.

  The bus now checks clients out of a pool that you pass in with `connect()`, also for single statements, rather than call its `query()`.

- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

## 2.4.0

### Minor Changes

- 338f264: Store workflows that are started by a key (#518). The table of each one gets a `workflow_key` column and a unique index on it, which `bus provision` adds, to a table that's in use too. Other tables, and what's provisioned for them, stay as they are. If transactions keep the table locked, it fails with `WorkflowTableLocked` rather than hold up the workflow's messages. [Workflow keys](https://node-ts.github.io/bus/persistence/postgres#workflow-keys) has the details.

## 2.3.0

### Minor Changes

- 42d1523: Report a message that can't be read, and is dead-lettered for that, to `withWideEvents()` (#514). Without this release of the transport, that's the one kind of message that gets no wide event.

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

- d2d32f3: `PostgresTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. Its role then also needs `SELECT` and `DELETE` on `transport_dead_letters`.
- 74d4634: `PostgresPersistence` supports [recurring messages](https://node-ts.github.io/bus/guide/recurring-messages) (#385). Postgres ends the transaction that sends one if the process hangs for 10 seconds, so that another instance can send it. That needs Postgres 9.6 or later. Other transactions have no such limit, as before.
- c0a2a99: A message is no longer delivered again while a slow handler is still working on it (#383). On SQS, PostgreSQL and Redis, the bus renews its visibility timeout every third of it while it's being handled, for up to 5 minutes. Change that with `withMaxLeaseRenewal()`, where `0` turns it off. `ctx.signal` is aborted when the message can't be held any longer. Update the transport and `@node-ts/bus-core` together: an older one of either renews nothing.

  What changes when you upgrade:

  - **A handler that never finishes is tried again later.** With the default timeout of 30 seconds, its first retry comes after about 5.5 minutes instead of 30 seconds, and it's dead-lettered after about 55 minutes instead of 5 (on SQS, about 80 instead of 8). Give the calls it makes a timeout, or lower `withMaxLeaseRenewal()`.
  - **On SQS, the service needs `sqs:GetQueueAttributes` on its queue.** Without it, the bus logs a warning and renews nothing, as before. `bus provision --dry-run --permissions` prints the policy. The bus reads the queue's own visibility timeout with it, also when you raise that while the service runs. Restart the service after you lower it.
  - **On PostgreSQL, a pool that you share with the transport** needs more connections than the bus' concurrency, or there's none left to renew with.

  A custom transport can implement `leaseMs` and `renewLease()`, and check them with `transportLeaseTests()` from `@node-ts/bus-test`. Without them it works as it did.

### Patch Changes

- 14049eb: `PostgresTransport` and `PostgresPersistence` recover by themselves after a failover (#499). When the database's server froze or dropped off the network without closing its connections, and a replacement took its address, a waiting query could hang until the service was restarted. TCP keepalive is now on for every connection they make, with a delay of 10 seconds. `keepAlive` and `keepAliveInitialDelayMillis` in `connection` still win, now for the connection that listens for messages too.

  A pool that you pass in needs those settings itself. [The docs](https://node-ts.github.io/bus/persistence/postgres#when-the-database-stops-answering) say how, and what keepalive doesn't cover.

## 2.1.0

### Minor Changes

- 888bf79: Park stored messages that can't be sent (#410). With `withDelayedDelivery({ parkAfterRefusals: 300 })`, the bus stops trying to send a delayed or outbox message once its transport has refused it that often, because its queue doesn't exist, it's too large or its address isn't one the transport sends to. The message is kept with its error, and an outage never parks one. List, replay and remove them with `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()`, or with `bus failed` from `@node-ts/bus-cli`.

  It's off by default. On Postgres it needs a new column: set it, run `bus provision` with that configuration, and then start the service with it. `initialize()` fails if the column is missing, the persistence can't park messages, or the bus is send-only or has a receiver, so it never sends them. Buses on 2.0 can share the database.

- 6a2a509: The bus logs an error, which names the message, when a handler ends the outbox's Postgres transaction, such as with `commit` or an ORM's own `transaction()` (#380). Nothing fails that didn't before, but from 3.0 it will. [Using an ORM with the outbox](https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own) shows what to do for each library. Update both packages, or the error only has the message's id.

  `Persistence.beginTransaction()` is given the name of the message, to use in logs.

### Patch Changes

- 74ef20a: When an adapter can't connect as the bus initializes or provisions, the error's message starts with which adapter it was, the host and port it tried, and the setting to check, such as ``RabbitMqTransport can't connect to RabbitMQ at localhost:5672. Check its `connectionString` setting: connect ECONNREFUSED 127.0.0.1:5672`` (#252). A wrong port used to give the same message for both. It also covers a wrong virtual host, and a password with a character that has to be percent-encoded. It's still the driver's own error, with the same class, `code` and other properties, and now a `help`. The error for an invalid URL no longer has the URL, and so the password, in its `input`.
- 6a2a509: Retry a message whose handler commits the outbox's Postgres transaction early and then fails (#380). Its inbox record was kept, so the retry was skipped as already handled, and the message was lost. What the failed attempt wrote is kept too, so the retry writes it again.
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

- 8a7c3f3: Fix connection and SQL handling in `PostgresPersistence` (#287):

  - `initialize()` no longer checks out a pool client it never used and held until `dispose()`, which took a pool slot for the life of the process.
  - Schema, table and index names and the `mapsTo` property are now quoted and escaped. A schema name that needs quoting (such as `Bus-Workflows` or `MixedCase`) now works, including across restarts, and a quote in a `mapsTo` property no longer breaks the SQL. Schema names are case-sensitive.
  - `initialize()` throws the new `InvalidSchemaName` for an empty schema name or one containing NUL. Errors are now exported from the package root.

- 1d40392: Add `PostgresTransport`, a transport that keeps the bus' queues in Postgres tables, so a service needs no message broker (#266). It receives with `for update skip locked` and a visibility timeout (`visibilityTimeoutMs`, default 30 s), fans published events and sent commands out to the queues subscribed to them, receives new messages straight away with `LISTEN/NOTIFY` and polls about every second as a fallback (`listen: false` for PgBouncer in transaction mode), retries after the recoverability policy's delay, and moves dead letters to a `transport_dead_letters` table. `bus provision` creates its tables, queue and subscriptions, and prints the grants it needs at runtime. It needs Postgres 13 or later, and throws `InvalidTransportDuration` for a `visibilityTimeoutMs` or `pollIntervalMs` that isn't above 0. See https://node-ts.github.io/bus/transports/postgres.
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

- 6b0f207: Fix creating the workflow tables failing with `duplicate key value violates unique constraint "pg_class_relname_nsp_index"` (#310):

  - Index names longer than Postgres' 63-byte identifier limit are now truncated with a hash of the full name, so the `(id, version)` index and the mapped property indexes no longer truncate to the same name. Before, all but one of them were skipped, or startup failed when they were created at once. Names that fit are unchanged, and an existing index created under the old truncated name is reused rather than duplicated.
  - Several processes provisioning the same schema, workflow table or index at once no longer fail when another one creates it first.

- 18f38e6: Fix lost Postgres connections ending the process (#370), such as in a restart or failover:

  - `PostgresPersistence` and `PostgresTransport` log a warning when an idle connection of a pool they made is lost. A pool you pass in needs its own `error` listener.
  - A connection lost while a `withOutbox()` transaction holds it, on any pool, is logged, and the message is retried.

- 7bcdfb2: Fix workflows reading another workflow's state when their state tables collide (#315). Two workflow states share a table when their `$name`s match in the first 63 bytes once invalid characters are stripped (Postgres truncates longer identifiers), or differ only in stripped characters such as `@acme/orders` and `acme/orders`. `getWorkflowState` now only returns rows whose `$name` is the requested state's, so they no longer see each other's state. Table names are unchanged.
- 38f56bf: `@types/pg` is now a dependency, since the package's own types use it, so a strict build no longer needs it installed separately. (#376)
- 9e5e621: Refuse a message the broker would never accept before it's stored or sent (#409). A handler's messages copy the sticky attributes and correlation id of the request, which its sender chose. If the broker can't hold them, only the message being handled fails, rather than every attempt at sending what was stored.

  - `send()` and `publish()` reject with the new `MessageNotSendable`, which names the message, the attribute and the fix. In a handler, `send()`, `publish()` and `ctx.reply()` don't reject with it. The message being handled fails with it once the handlers finish, and the recoverability policy retries and dead-letters it. `bus.transaction()` rejects with it once its work finishes, and rolls back.
  - Middleware can do other work between calling `next()` and awaiting it without a rejection ending the process. If it never awaits `next()`, the bus does, so an error still fails the message or the send.
  - In a handler, `ctx.reply()` to a missing or invalid return address does the same with `ReturnAddressMissing` and `ReturnAddressInvalid`, rather than rejecting. Whoever sent the request chose the address, and a rejection that nothing awaits ends the process.
  - `Transport` has a new optional `assertSendable({ message, attributes, headers, destination })`, where a transport throws `MessageNotSendable`, or `TransportHeaderReserved` for a reserved header.
  - The SQS transport checks the names, values and size that SNS allows, RabbitMQ the size of the headers and properties, and Azure Service Bus the types and size of the properties. `AzureServiceBusMessageTooLarge` is a `MessageNotSendable`. `PostgresPersistence` and `PostgresTransport` refuse text that Postgres can't store: a NUL character, or half of a surrogate pair (#444).
  - A stored message that fails with `MessageNotSendable` when it's sent is kept and tried again later, and doesn't pause the sending of others.
  - `transportTests` takes optional `attributeLimits`: sticky attributes the transport must accept and refuse, on replies too.

  **Breaking:** the SQS transport refuses messages over 256 KiB with their attributes, which is what SNS accepts by default. If you've raised the `MaximumMessageSize` of your topics, set the new `maxMessageSize` option to match.

- 031105a: **Breaking:** `PostgresPersistence` and `MongodbPersistence` refuse a workflow state that would be stored in one of the bus' own tables or collections, such as one named `inbox` or `Inbox` (#461). On MongoDB only its first instance was saved, and on Postgres provisioning failed with an error that didn't say why. `provision()`, including a dry run, and `initialize()` now throw the new `WorkflowStateNameReserved`, before anything is created or connected. The names of the tables of `PostgresTransport` are reserved too, whichever transport the bus uses. Names such as `my-app/inbox` aren't affected. See `MIGRATING.md` for the names, and what to do with state that 1.x stored under one.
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

- edf6634: A message that fails is now always retried or dead-lettered, whatever it or its error contains (#414). On every transport, some values made the bus throw while it settled the message, so the recoverability policy was never asked or its decision never carried out, and the message was handled again and again without reaching the dead letter queue:

  - An error with data nested thousands of levels deep, or a getter or `toJSON` that throws. It's now logged with the nesting cut off at 100 levels, and an object that can't be read is logged with only its name, message and stack.
  - An error whose `name`, `message` or `stack` isn't a string, or a thrown value that can't be turned into text, such as `Object.create(null)`. The `bus-failure` metadata now always holds text, and `error.name` is truncated to 200 characters.
  - A `messageId` that isn't a string, which only a sender outside the bus can set. It's left out of `bus-failure`, and the message's attributes still have it.
  - A logger that throws on what it's given, such as one that writes JSON. The bus now logs the message again with a copy of its context that JSON can write, and the logger's error in `loggingError`, and carries on. If that throws too, it warns once on the console.

  The errors the bus logs are now limited to about 1,000,000 characters each, and each text in them to 200,000, with `[Truncated]` where something was left out. An error with a 20 MB message, or that refers to the same objects many times, could write a very large log or block the process. A bigint in an error is logged as text.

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
