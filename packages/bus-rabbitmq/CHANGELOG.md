# @node-ts/bus-rabbitmq

## 2.3.0

### Minor Changes

- 42d1523: Report a message that can't be read, and is dead-lettered for that, to `withWideEvents()` (#514). Without this release of the transport, that's the one kind of message that gets no wide event.

### Patch Changes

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

- d2d32f3: `RabbitMqTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. RabbitMQ deletes a message that's taken and put back too often. Before RabbitMQ 4.3 each look counts, so it reads the limit through `managementUrl` first, and refuses a queue where looking could delete dead letters.
- d22112f: Refuse to start when the topic or exchange of a message the bus sends doesn't exist, with `withResourceVerification({ sentMessages: true })` (#483). `initialize()` then throws a `ResourcesNotProvisioned` that names each one that's missing, rather than each send failing later. It covers the messages in `withSentMessages()` and the bus' message types, and works on a send-only bus.

  It's off by default, since a service may run today with a missing topic that it never sends to. On SQS it needs the `sns:GetTopicAttributes` permission, which the policy that `bus provision --permissions` prints includes once it's on. When the service isn't allowed to check a topic, `initialize()` throws `SqsTopicCheckRefused`, `RabbitMqResourceCheckRefused` or `AzureServiceBusTopicCheckRefused` instead. A custom transport with `hasMessageTopics` supports it by implementing `findMissingMessageTopics()`.

### Patch Changes

- c0a2a99: A process no longer keeps running if the bus' time to close was up while its RabbitMQ connection was closing (#383). The transport took the connection for lost and connected again.
- c20db00: A message sent just before the bus is disposed is no longer rejected because its exchange was still being checked, or the channel for sends was still being opened (#500). `RabbitMqTransport` now waits for that within the time it already had to close, and then sends the message.
- d2d32f3: A message with a `CC` or `BCC` header, which another client can send, is no longer sent to those queues again each time it's retried or dead-lettered. The transport copies a message to do that, and RabbitMQ routed each copy there too. The copies now leave out both headers.
- 4759605: A retry is no longer lost when a deleted service queue is provisioned again while the bus runs (#507). `bus provision` declares the queue before it binds it, and RabbitMQ dropped a retry that fell due in between, or with quorum queues delivered it 3 minutes later. A retry that would fall due within 10 seconds of the queue's return now waits in its retry queue until they're over, so one with a short delay can arrive up to 10 seconds late. The same goes for messages that weren't handled yet when the bus stops. Other retries keep their delay.
- d22112f: Say how to fix a send of a message whose topic or exchange wasn't provisioned (#483). The error names the message and says to add it to `withSentMessages()` and run `bus provision`.

  The errors are the same ones as before, so code that checks for them keeps working. RabbitMQ and Azure Service Bus reject with `ResourcesNotProvisioned`, which now has the message's name in `messageName`. SQS rejects with SNS' `NotFoundException`, or with its `AuthorizationErrorException` when the service isn't allowed to publish to the topic, and Azure Service Bus with the client's `UnauthorizedAccess` error when it isn't allowed to send. Those have the explanation added to their message. A refusal doesn't say that the topic is missing, only that it can be.

## 2.1.0

### Patch Changes

- 74ef20a: When an adapter can't connect as the bus initializes or provisions, the error's message starts with which adapter it was, the host and port it tried, and the setting to check, such as ``RabbitMqTransport can't connect to RabbitMQ at localhost:5672. Check its `connectionString` setting: connect ECONNREFUSED 127.0.0.1:5672`` (#252). A wrong port used to give the same message for both. It also covers a wrong virtual host, and a password with a character that has to be percent-encoded. It's still the driver's own error, with the same class, `code` and other properties, and now a `help`. The error for an invalid URL no longer has the URL, and so the password, in its `input`.
- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.
- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
- 90492ef: A bus on RabbitMQ no longer loses messages when it stops after its service queue was deleted and RabbitMQ is slow to answer. It gave up on moving them to the dead letter queue 5 to 10 seconds after it began to stop, though nothing else had them, and logged that they would be delivered again. It now waits for as long as `dispose()` waits for the broker, 25 seconds. It also keeps messages that it had received but not read, even if it already receives from a new queue. If it has to give up, or has reached `connectionRecovery.maxRetries`, it logs an error with the id of each message that may be lost.
- 4fcd7e2: A service on RabbitMQ 3.13 receives again after its quorum queue was deleted and declared again within about 50 ms, such as by a script (#446). RabbitMQ doesn't tell the service that its consumer is gone, so it used to receive nothing until it was restarted, without an error. The transport now consumes again within 30 seconds of the last message it handled. It needs no provisioning and no new permission.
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

- a35e050: **Breaking:** no log at any level holds a message's body, attributes, sticky attributes, return address or raw broker message, or a workflow's state (#444). Logs have the message's name, its id, how many attempts failed and the error instead. Update anything that reads those logs.

  - A message that isn't JSON, or is JSON but not an object, fails with the new `ReceivedMessageInvalid`, which doesn't quote it as the `SyntaxError` before it did. A body of `null` is dead-lettered on every transport.
  - Postgres' errors no longer hold what it quoted from a message or workflow state that it couldn't store, such as a row that a constraint of yours refuses. They still name the constraint and table.
  - `transportTests` and `workflowStateRoundTripTests` in `@node-ts/bus-test` check what your adapter logs.

- 7e23496: Give every message a `messageId` and `sentAt`, and transports an `endpointName` (#322):

  - `MessageAttributes` has optional `messageId` and `sentAt` (ISO 8601) fields, also accepted by `messageAttributes()`. The bus sets a new UUID and the current time on every message it sends, unless the caller passes them to `send` or `publish`. Unlike `correlationId`, they aren't copied from the message being handled.
  - The SQS transport carries them as top-level SNS message attributes, so they also reach `@node-ts/bus-sqs-lambda`. The RabbitMQ transport uses the bus `messageId` as the AMQP `messageId` property, and carries `sentAt` in a header. Both keep them across retries and in the dead letter queue, as `InMemoryQueue` does.
  - **Breaking:** `Transport` has a required readonly `endpointName`, the name of the queue the bus receives from. `SqsTransport` returns `queueName` or the name from `queueArn`, `RabbitMqTransport` returns `queueName`, and `InMemoryQueue` takes a new `endpointName` option that defaults to `in-memory`. Custom transports must add it.
  - **Breaking:** `transportTests` checks that a transport keeps `messageId` and `sentAt` on every retry and in the dead letter queue, so `readAllFromDeadLetterQueue` must return them.

- b78d2aa: Add `withMiddleware()`, which takes `BusMiddleware` with three stages: `incoming` wraps the handling of each received message, `handler` wraps each handler and workflow handler inside its outbox, and `outgoing` wraps each `send()` and `publish()`, where it can change the attributes and set native transport `headers` (#263). `Transport.send` and `publish` take an optional `TransportSendOptions` with those headers: the RabbitMQ transport writes them as AMQP headers, which survive retries, and the SQS transport as SNS message attributes under their own names. Both reject a name they or the broker use with `TransportHeaderReserved`, through the new optional `Transport.assertSendable()`, which the bus calls before buffering or sending a message, so the `send()` or `publish()` itself rejects. The in-memory queue keeps headers on its raw message.

  **Breaking:** the lifecycle emitters on `BusInstance` (`beforeSend`, `beforePublish`, `afterSend`, `afterPublish`, `afterReceive`, `beforeDispatch`, `afterDispatch` and `onError`) and their payload types, `withMessageReadMiddleware()`, `MiddlewareDispatcher` and `TypedEmitter` are removed, and `Middleware` and `Next` are now async. Move hooks and read middleware to `withMiddleware()`, as described in `MIGRATING.md`. An incoming middleware that doesn't call `next()` now has its message deleted, where read middleware left it in flight until the transport redelivered it.

- fe2c93b: Add `bus prune`, which finds the subscriptions and bindings of a service's own queue to the topics or exchanges of messages it no longer handles, and with `--apply`, removes them (#283).

  - `@node-ts/bus-cli`: `bus prune <module> [--export <name>] [--apply] [--allow-empty] [--allow-custom-handlers] [--keep <name>] [--allow-missing] [--check] [--json]` loads the bus like `bus provision`. It only reports unless given `--apply`, prints what it finds before removing it, removes only what it printed, and exits with `3` under `--check` when something would be removed. If anything can't be removed, it reports what was removed and what failed, then exits with `1`. The JSON report is the exported `PruneReport` (`formatVersion: 1`). Run it after a rollout; to roll back, run `bus provision` with the old version.
  - `@node-ts/bus-core`: `bus.prune({ apply, only, keep, allowEmpty, allowCustomHandlersWithoutTopic, allowMissing })` calls the new optional `Transport.prune(options)`, which takes `TransportPruneOptions` and returns a `PruningPlan` (`{ adapter, resources, removed, failed, notFound }`). `only` limits removal to an approved list, and `keep` names topics or exchanges to leave, since a subscription or binding made by hand with default settings can't be told apart from the bus' own. It throws `PruneResourcesMissing`, removing nothing, when the queue isn't subscribed or bound to everything in `keep` or, unless `allowMissing` is set, everything the bus handles, so run it with the service's version and exact environment. It throws `PruneRefused` for a send-only bus or a scheduler, a bus that handles no message unless `allowEmpty` is set, and a bus with a custom handler that has no `topicIdentifier` unless `allowCustomHandlersWithoutTopic` is set, and `PruneIncomplete`, with what was removed and what failed, when anything couldn't be removed.
  - `@node-ts/bus-sqs`: `SqsTransport.prune()` lists the queue's subscriptions with `ListSubscriptions` and unsubscribes those to topics the bus no longer handles, leaving any with raw message delivery, a filter policy, a redrive policy or a subscription role, or to a topic outside the accounts and regions of the bus' own topics. It needs `sns:ListSubscriptions` on `*`, `sns:GetSubscriptionAttributes`, `sns:Unsubscribe` and, for topics in other accounts, `sns:ListSubscriptionsByTopic`.
  - `@node-ts/bus-rabbitmq`: `RabbitMqTransport.prune()` lists the queue's bindings through the management API at the new `managementUrl` option and unbinds those from fanout exchanges the bus no longer handles. It needs a user with the management tag and access to the vhost, plus `write` on the queue and `read` on the exchanges.

  Nothing ever deletes a topic, exchange or queue, or touches another service's queue.

- a67d9cb: `RabbitMqTransport` now counts deliveries that ended without the message being settled, because the process stopped or lost its connection, so the bus dead-letters a message that never finishes after 10 of them (see `withAbandonedMessageLimit()`). Stopping the bus counts a message that wasn't handled once at most, so use a limit of 2 or more. `abandonedDeliveries`, `x-delivery-count` and `x-acquired-count` are now reserved header names (#372).
- 8a7c3f3: Upgrade `amqplib` to 2.2. It ships its own types, so `@types/amqplib` is no longer needed. `heartbeat=0` in a connection string now disables heartbeats instead of using the server default (#279).
- aa7096b: **Breaking:** `RabbitMqTransport` waits for RabbitMQ to confirm each message, and sends messages as persistent by default (#368). A send used to resolve before the broker had the message, so one could be lost when the connection dropped, even with `withOutbox()`. A retried or dead-lettered message is now only acked once RabbitMQ confirms its copy.

  - **Breaking:** `persistentMessages` defaults to `true`. Existing queues don't change.
  - **Breaking:** A send, publish or reply resolves once RabbitMQ confirms it. If the connection is lost first, the message is sent again with the same `messageId`. While RabbitMQ has a memory or disk alarm, sends wait for it to clear.
  - **Breaking:** A send rejects with the new `RabbitMqMessageNotConfirmed` when RabbitMQ refuses the message, or when the bus is disposed first. When one message makes RabbitMQ close the connection, only that one is rejected.
  - **Breaking:** A message can have at most 56 KB of headers, its attributes included. One close to 64 KB couldn't be retried or dead-lettered, and one over it closed the connection.
  - **Breaking:** A reply to a queue that doesn't exist throws `EndpointNotFound`. It used to be dropped.
  - **Breaking:** `droppedHeaders` and `deadLetterPending` are reserved header names. On a dead letter, `droppedHeaders` names the headers that were left out because they didn't fit.
  - **Breaking:** Copies of retried and dead-lettered messages are always persistent, and leave out the original's `userId` and `expiration`. RabbitMQ refused the copy of a message from another user, and a sender's `expiration` removed its dead letter from the queue.
  - A message that the dead letter queue refuses, such as when it's missing or full, waits in a retry queue and is tried again every 30 seconds without its handler running. It used to be lost. When a retry queue is missing, the message is retried from the back of the service queue.
  - `dispose()` waits until RabbitMQ confirms what handlers sent, however long an outage or alarm lasts, and logs a warning every minute. With `withOutbox()` it leaves stored messages for another instance after 5 seconds.
  - Messages are sent on a channel of their own, so one that RabbitMQ refuses no longer repeats the messages being handled, and sends carry on when the connection is lost while the service queue is missing.

- a67d9cb: **Breaking:** `RabbitMqTransport` now declares quorum queues by default. RabbitMQ can't change the type of a queue, so provisioning a service that already has classic queues throws `RabbitMqQueueMismatch`, and changes nothing. To upgrade, set `queueType: 'classic'`, which keeps the queues it has. Services with quorum queues don't declare the legacy `<queue>-retry` queue (#372).
- 8a7c3f3: The transport now reconnects with backoff when its connection or channel is lost, and resumes consuming. With `withAutoProvision()`, it declares its topology again too. Tune or disable it with the new `connectionRecovery` setting. When recovery gives up or is disabled, sending throws `RabbitMqConnectionRecoveryFailed` (#281).
- 8a7c3f3: Failed messages are now retried after the delay that the bus' recoverability policy chooses, instead of straight away. They are held in durable `<queue>-retry-<n>ms` queues (14 of them, one per power of four from 64 ms), which `bus provision` declares with the service queue, and dead-lettered back to the service queue when the delay expires, with no broker plugin needed. A message can wait up to four times its delay. With `queueType: 'classic'`, the legacy `<queue>-retry` queue is still declared so that messages already in it drain (#285, #372).
- 5e28d0d: Add a configurable recoverability policy and failure metadata on dead-lettered messages (#262):

  - `withRecoverability(policy)` sets a plain function of the failure (`error`, `message`, `attributes`, `failedAttempts`) that returns `retry(delay)` or `deadLetter()`. `defaultRecoverability({ maxAttempts = 10, delay = exponentialBackoff(), unrecoverable = [] })` builds the default, with the same exponential delays as before. A message that fails with an `unrecoverable` error, found anywhere in the handler errors with `causedBy()`, is dead-lettered on its first failure.
  - Every dead-lettered message carries a `bus-failure` header with its error's name, message and stack (truncated), `failedAttempts`, `endpoint`, `messageId` and `failedAt`. Read it with `fromFailureHeader()`. RabbitMQ writes it as an AMQP header, SQS as an SQS message attribute, and `InMemoryQueue` in the raw message's headers. Transports reserve the name, and also add it to messages they dead-letter because they can't be parsed.
  - The bus settles each message exactly once, after handling finishes. `failMessage()` now dead-letters the message once handling finishes and is never retried, even if the handler then throws: on RabbitMQ, failing a message and then throwing used to dead-letter a copy and retry it as well, on every attempt. `returnMessage()` followed by a throw no longer returns the message twice. **Breaking:** a handler that calls `failMessage()` or `returnMessage()` now has its sends dropped and, in a workflow, its state changes not saved, even if it then resolves, as when it throws. The outgoing middleware rejects a `bus-failure` header on every transport, and a policy that returns anything but `retry()` with a finite delay or `deadLetter()` dead-letters the message. `retry()` clamps its delay between 0 and `MAX_RETRY_DELAY`.
  - `BusSqsLambdaReceiver`, and any receiver, applies the policy: a retried record's visibility is set to the policy's delay and it's reported to Lambda as failed, and a dead-lettered record is moved to the dead letter queue and reported as handled. `TransportMessage.failedAttempts` comes from the record's receive count.
  - The SQS transport's `maxReceiveCount` default is raised from 10 to 15, so the queue's redrive policy is only a backstop for messages that crash the process. Queues created with the old default are updated when they're provisioned.
  - The RabbitMQ transport leaves its `failedAttempts` header off dead-lettered messages, so a message moved back with a shovel gets all its attempts again.
  - `transportTests` checks that `failedAttempts` counts up, that a message is dead-lettered at the policy's `maxAttempts`, that an unrecoverable error is dead-lettered on its first failure, and that every dead-lettered message has its `bus-failure` metadata.

  **Breaking:** `withRetryStrategy()`, `RetryStrategy`, `DefaultRetryStrategy` and `CoreDependencies.retryStrategy` are removed; use `withRecoverability()`. The `maxRetries` option of `RabbitMqTransport` and `InMemoryQueue` is removed; use `defaultRecoverability({ maxAttempts })`. The `Transport` contract changes: `TransportMessage` has a required `failedAttempts`, `returnMessage(message, delay)` takes the delay from the bus and never dead-letters, and `fail(message, failure)` takes the failure metadata and must remove the message from the service queue, since the bus no longer deletes it afterwards. `readAllFromDeadLetterQueue` in `transportTests` must return each message's `failure`.

- 9e5e621: Refuse a message the broker would never accept before it's stored or sent (#409). A handler's messages copy the sticky attributes and correlation id of the request, which its sender chose. If the broker can't hold them, only the message being handled fails, rather than every attempt at sending what was stored.

  - `send()` and `publish()` reject with the new `MessageNotSendable`, which names the message, the attribute and the fix. In a handler, `send()`, `publish()` and `ctx.reply()` don't reject with it. The message being handled fails with it once the handlers finish, and the recoverability policy retries and dead-letters it. `bus.transaction()` rejects with it once its work finishes, and rolls back.
  - Middleware can do other work between calling `next()` and awaiting it without a rejection ending the process. If it never awaits `next()`, the bus does, so an error still fails the message or the send.
  - In a handler, `ctx.reply()` to a missing or invalid return address does the same with `ReturnAddressMissing` and `ReturnAddressInvalid`, rather than rejecting. Whoever sent the request chose the address, and a rejection that nothing awaits ends the process.
  - `Transport` has a new optional `assertSendable({ message, attributes, headers, destination })`, where a transport throws `MessageNotSendable`, or `TransportHeaderReserved` for a reserved header.
  - The SQS transport checks the names, values and size that SNS allows, RabbitMQ the size of the headers and properties, and Azure Service Bus the types and size of the properties. `AzureServiceBusMessageTooLarge` is a `MessageNotSendable`. `PostgresPersistence` and `PostgresTransport` refuse text that Postgres can't store: a NUL character, or half of a surrogate pair (#444).
  - A stored message that fails with `MessageNotSendable` when it's sent is kept and tried again later, and doesn't pause the sending of others.
  - `transportTests` takes optional `attributeLimits`: sticky attributes the transport must accept and refuse, on replies too.

  **Breaking:** the SQS transport refuses messages over 256 KiB with their attributes, which is what SNS accepts by default. If you've raised the `MaximumMessageSize` of your topics, set the new `maxMessageSize` option to match.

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

- 7a9a212: A message that can't be parsed now goes straight to the dead letter queue (#294). `RabbitMqTransport` used to leave it unacked, so it held a prefetch slot and, with a concurrency of 1, stopped the service handling anything else. `SqsTransport` used to make it visible again on every read until the queue's redrive policy moved it.
- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 97b5d6f: Drop the `uuid` dependency. Correlation, workflow and message ids now come from Node's built-in `crypto.randomUUID()`, which also produces v4 UUIDs (#247).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- 15036db: The transport now consumes again when RabbitMQ cancels its consumer, such as when the service queue is deleted, instead of silently receiving nothing until the bus is restarted. It backs off as set by `connectionRecovery`, and logs an error naming the queue while it's missing. Starting the bus while the queue is missing waits for it in the same way, or throws `ResourcesNotProvisioned` when recovery is disabled. Stopping the bus now cancels the consumer and returns prefetched messages to the queue straight away (#369).
- edf6634: A message with headers that only another client sends is retried and dead-lettered like any other (#414):

  - An `x-death` header that isn't a list of the broker's records, or a `failedAttempts` that isn't a finite number, is ignored when counting attempts.
  - A header that can't be sent again, such as `NaN`, a table nested more than 100 levels deep or one with a `!` key, is left out of retries and dead letters and named in `droppedHeaders`.

- 887bd2a: A bus whose service queue is missing, or can't be consumed from, keeps sending and keeps trying to consume, however long that takes (#401). An error that names the queue is logged, then at most once a minute.

  - A message being handled, or not read yet, when the service queue is deleted is retried or dead-lettered as usual, rather than lost with the queue (#372). A retry waits until the queue exists. If the bus stops first, it goes to the dead letter queue.
  - With `withAutoProvision()`, a send of a message that this service handles waits while a queue can't be found, such as while its node is down, since RabbitMQ would confirm it and then drop it. When RabbitMQ refuses to declare the queues, such as after one was recreated with other arguments, the send rejects with the new `RabbitMqTopologyRefused`, which names the queue and the fix. Messages that only other services handle are sent.
  - If such a bus stops before its queue is back, sends that wait for the queue reject with `RabbitMqTopologyRefused` after 5 seconds.

- a67d9cb: `RabbitMqTransport` no longer waits for more data before it sends a small packet (`noDelay`), so messages arrive sooner when a bus isn't busy (#372).
- cab5ca0: Messages that RabbitMQ can't take, or can't take again, don't hold up others (#419):

  - A message is rejected as `refused` once RabbitMQ closes the channel with an error for it alone, or closes the connection with an error for it alone twice. When the connection is lost without an error, everything is sent again and nothing is rejected, however often that happens.
  - A received message is retried and dead-lettered without its `messageId`, or any other property or header name, that isn't valid UTF-8 and is too long to send again.

- 38f56bf: Add `withSentMessages()`, which lists the messages a bus sends, so `bus provision` creates their topics or exchanges and allows the service to send them without message types for them. It takes message classes and `defineCommand`/`defineEvent` definitions, on receiving and send-only buses.

  `bus provision` warns about a bus that has neither message types nor `withSentMessages()`, on a transport with a topic or exchange per message. Call it with no arguments if the bus sends nothing else. Such a transport sets the new optional `Transport.hasMessageTopics`, as the SQS, RabbitMQ and Azure Service Bus transports do. (#376)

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
