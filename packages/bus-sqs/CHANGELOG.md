# @node-ts/bus-sqs

## 2.5.0

### Patch Changes

- c01fe64: A message whose handler outlasts its visibility timeout and then fails is no longer dead-lettered twice (#531). `SqsTransport` only copies a message to the dead letter queue while it still holds it, since another instance may have it otherwise. This needs no new permission.

  What changes for such a message, on a queue that has a redrive policy, as those the bus makes do:

  - It's dead-lettered when the same instance receives it again, without running the handler, and with the failure metadata of the first error. The first attempt has the outcome `settlement-failed`, with the error `SqsMessageNoLongerHeld`, rather than `dead-lettered`, so check alerts that go by the outcome.
  - If another instance gets it first, or the service was restarted, its handler runs once more there. When it always takes too long, it can run more often than your recoverability policy says, up to `maxReceiveCount` times (15 by default). SQS then moves the message itself, without failure metadata.

  A queue without a redrive policy works as before: the message is dead-lettered straight away, and could be twice. So does a service that isn't allowed to read the queue's attributes.

- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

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

- d2d32f3: `SqsTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. The credentials then also need `ReceiveMessage`, `DeleteMessage`, `ChangeMessageVisibility` and `GetQueueAttributes` on the dead letter queue, and `SendMessage` on the service queue.

  A dead letter that's too large with its failure now keeps a shorter one, without the stack, so that it still says which service it's from. It used to lose all of it.

- c0a2a99: A message is no longer delivered again while a slow handler is still working on it (#383). On SQS, PostgreSQL and Redis, the bus renews its visibility timeout every third of it while it's being handled, for up to 5 minutes. Change that with `withMaxLeaseRenewal()`, where `0` turns it off. `ctx.signal` is aborted when the message can't be held any longer. Update the transport and `@node-ts/bus-core` together: an older one of either renews nothing.

  What changes when you upgrade:

  - **A handler that never finishes is tried again later.** With the default timeout of 30 seconds, its first retry comes after about 5.5 minutes instead of 30 seconds, and it's dead-lettered after about 55 minutes instead of 5 (on SQS, about 80 instead of 8). Give the calls it makes a timeout, or lower `withMaxLeaseRenewal()`.
  - **On SQS, the service needs `sqs:GetQueueAttributes` on its queue.** Without it, the bus logs a warning and renews nothing, as before. `bus provision --dry-run --permissions` prints the policy. The bus reads the queue's own visibility timeout with it, also when you raise that while the service runs. Restart the service after you lower it.
  - **On PostgreSQL, a pool that you share with the transport** needs more connections than the bus' concurrency, or there's none left to renew with.

  A custom transport can implement `leaseMs` and `renewLease()`, and check them with `transportLeaseTests()` from `@node-ts/bus-test`. Without them it works as it did.

- 2897310: `SqsTransport` makes fewer requests, which AWS bills for (#384). Messages of one type that are sent at the same moment are published up to 10 in a request, so a handler that publishes 100 events makes 10 requests instead of 100. Receiving and deleting still take a request for each message.

  There's nothing to set, and it needs no new permissions. A message that's sent by itself leaves as soon as before. If SNS doesn't confirm one message of a request, only that one is sent again, and its `send()` or `publish()` rejects with the same error as before. If a request is throttled or gets no answer, every message in it rejects. FIFO topics still get a request for each message.

  **If something of yours sits between the bus and SNS**, check that it handles `PublishBatchCommand` as well as `PublishCommand`. Middleware on your own `SNSClient`, and instrumentation of the AWS SDK, that only handle `PublishCommand` don't see messages that are sent together. Any trace context they add to each message is then missing. OpenTelemetry's `@opentelemetry/instrumentation-aws-sdk` is one of these. The bus never read that context, but the receive spans of that instrumentation link to it if `sqsExtractContextPropagationFromPayload` is on, and so can other subscribers of the topic. `@node-ts/bus-opentelemetry` still links each message to where it was sent.

  Tests with a mock `SNSClient` that only stubs `PublishCommand` work as before. One that throws for any other command has to handle `PublishBatchCommand` too.

  It was tested on LocalStack, and not on AWS itself.

- d22112f: Say how to fix a send of a message whose topic or exchange wasn't provisioned (#483). The error names the message and says to add it to `withSentMessages()` and run `bus provision`.

  The errors are the same ones as before, so code that checks for them keeps working. RabbitMQ and Azure Service Bus reject with `ResourcesNotProvisioned`, which now has the message's name in `messageName`. SQS rejects with SNS' `NotFoundException`, or with its `AuthorizationErrorException` when the service isn't allowed to publish to the topic, and Azure Service Bus with the client's `UnauthorizedAccess` error when it isn't allowed to send. Those have the explanation added to their message. A refusal doesn't say that the topic is missing, only that it can be.

- d22112f: Refuse to start when the topic or exchange of a message the bus sends doesn't exist, with `withResourceVerification({ sentMessages: true })` (#483). `initialize()` then throws a `ResourcesNotProvisioned` that names each one that's missing, rather than each send failing later. It covers the messages in `withSentMessages()` and the bus' message types, and works on a send-only bus.

  It's off by default, since a service may run today with a missing topic that it never sends to. On SQS it needs the `sns:GetTopicAttributes` permission, which the policy that `bus provision --permissions` prints includes once it's on. When the service isn't allowed to check a topic, `initialize()` throws `SqsTopicCheckRefused`, `RabbitMqResourceCheckRefused` or `AzureServiceBusTopicCheckRefused` instead. A custom transport with `hasMessageTopics` supports it by implementing `findMissingMessageTopics()`.

## 2.1.0

### Patch Changes

- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.
- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
- 888bf79: The message of a `MessageNotSendable` for something SNS or SQS refused as invalid has AWS' name for the error, but no longer its text, which could quote a value of the message. That text is still on the error's `cause` (#410).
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

- 8a7c3f3: Upgrade `@aws-sdk/client-sqs` and `@aws-sdk/client-sns` to 3.1142.0. `SqsTransport` takes `SQSClient`/`SNSClient` instances from these versions, so upgrade your own copies to match if you pass clients in (#279).
- a491199: **Breaking:** the default `SQSClient` no longer sends requests for a queue to the public AWS endpoint when another endpoint is only set in the environment (#367). Every SQS request now goes to the endpoint the environment sets:

  - `AWS_ENDPOINT_URL` or `AWS_ENDPOINT_URL_SQS`, such as LocalStack or a VPC endpoint.
  - FIPS or dual-stack endpoints, with `AWS_USE_FIPS_ENDPOINT` or `AWS_USE_DUALSTACK_ENDPOINT`. Requests for a queue used to ignore these settings, so check your network and IAM policies allow those endpoints.

  An `SQSClient` you pass in still sends its own requests where it did before. For it to use an endpoint from the environment, set `useQueueUrlAsEndpoint: false` on it, or set `endpoint`.

  Replies to queues in other regions follow the same setting as the main client. With the default client, or one with `useQueueUrlAsEndpoint: false`, they go to the environment's endpoint too, so they fail when:

  - it's a VPC endpoint, which only serves its own region
  - FIPS is turned on and SQS has no FIPS endpoint in the queue's region

  To reply across regions in those cases, pass an `SQSClient` with neither setting. All of its requests for a queue, including your own service's, then go to the public endpoint of the queue's region.

- a35e050: **Breaking:** remove exports that nothing used, before 2.0 freezes them (#444): the `BusInitializeOptions` and `MessageName` types and `assertUnreachable()`. `SqsTransport.queueUrl` and `deadLetterQueueUrl` can only be read, and are `undefined` until the bus is initialized or provisioned. MIGRATING.md says what to use instead.

  `HandlerRegistry`, `HandlerRegistrations`, `HandlerResolver`, `DefaultHandlerRegistry`, `DefaultMessageSerializer`, `isClassHandler`, `isRecoverabilityAction` and `sleep` in `@node-ts/bus-core`, and `fromMessageAttributeMap`, `parseSnsEnvelope` and `toFailedAttempts` in `@node-ts/bus-sqs`, are marked `@internal`. They're for the `@node-ts` packages, and can change in a minor version.

- 710bd96: Messages that can't be read are no longer lost, and no longer fail the messages around them (#374).

  **Breaking:** `SqsTransport` moves a message without an SNS envelope, such as an S3 notification sent straight to the queue, to the dead letter queue instead of deleting it, so these messages can now build up there. Its body and attributes are unchanged, and its failure metadata has a `SnsEnvelopeMissing` error.

  **Breaking:** `BusSqsLambdaReceiver` reads each record of a batch on its own. One that can't be read fails with an `UnreadableSqsRecord` error, and the others are handled. It used to fail the whole batch before any record was handled. `receive()` no longer throws for such a record, so a receiver that wraps or extends it gets a message with a `readError` and a placeholder `domainMessage`.

  `TransportMessage` gains an optional `readError`, which any `Receiver` can set to fail only a message it can't read.

  `SqsTransport` can now dead-letter messages, unreadable or failed, that SQS rejected on every attempt: those from a FIFO queue, which keep their message group, and those that the failure metadata takes over a limit such as the maximum message size, which are sent without it.

### Patch Changes

- 7a9a212: A message that can't be parsed now goes straight to the dead letter queue (#294). `RabbitMqTransport` used to leave it unacked, so it held a prefetch slot and, with a concurrency of 1, stopped the service handling anything else. `SqsTransport` used to make it visible again on every read until the queue's redrive policy moved it.
- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 97b5d6f: Drop the `uuid` dependency. Correlation, workflow and message ids now come from Node's built-in `crypto.randomUUID()`, which also produces v4 UUIDs (#247).
- ebc5ca5: A service bundled with esbuild as an ES module no longer throws `Dynamic require of "node:util" is not supported` when it starts (#379). `@node-ts/bus-core` needs no options, and the drivers of most adapters need a banner: see [Bundling](https://node-ts.github.io/bus/guide/bundling) for what each package needs, and for AWS Lambda.

  **Breaking:** the default logger no longer uses the `debug` package. `DEBUG` takes the same patterns, and output that's piped to a file is the same. In a terminal, logs now start with the time instead of being coloured and ending with `+0ms`, and `DEBUG_*` variables such as `DEBUG_DEPTH` do nothing.

  A minified service also works without keeping class names. A send-only bus with message types provisions its topics, where some minifiers made it provision none. `withHandler()` accepts a class with no name, and `withWorkflow()` accepts different classes with the same name.

  **Breaking:** `jest.mock('node:crypto')` and `jest.mock('node:timers/promises')` no longer reach the bus. Replace the function on the module instead, such as with `jest.spyOn(crypto, 'randomUUID')`.

- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- 38f56bf: Add `withSentMessages()`, which lists the messages a bus sends, so `bus provision` creates their topics or exchanges and allows the service to send them without message types for them. It takes message classes and `defineCommand`/`defineEvent` definitions, on receiving and send-only buses.

  `bus provision` warns about a bus that has neither message types nor `withSentMessages()`, on a transport with a topic or exchange per message. Call it with no arguments if the bus sends nothing else. Such a transport sets the new optional `Transport.hasMessageTopics`, as the SQS, RabbitMQ and Azure Service Bus transports do. (#376)

- 8a7c3f3: Fix queue attribute syncing and config defaults (#284):

  - `bus provision` only updates queue attributes when they differ from the configuration.
  - An explicit `0` for `waitTimeSeconds`, `visibilityTimeout` or `messageRetentionPeriod` is now used instead of being replaced by the default. **`messageRetentionPeriod: 0` now fails with an AWS validation error** (the SQS minimum is 60 seconds); it used to silently become 14 days.
  - Retry visibility timeouts are capped at the SQS maximum of 12 hours.

- 1cf6d4c: Fix message attribute encoding (#296):

  - Boolean attributes and sticky attributes are now sent as the SNS data type `String.boolean` and decoded back to booleans. Before, they used a `Boolean` data type that SNS rejects, so sending or publishing a message with a boolean attribute failed.
  - Attributes whose value is `false` or `0` are now delivered instead of being dropped. Empty strings are still left out, because SNS rejects empty attribute values.

- 97b5d6f: Depend on `@aws-sdk/client-sqs` and `@aws-sdk/client-sns` `^3.1142.0` instead of the exact version, so your package manager can share one copy of the SDK with your app and the `SQSClient`/`SNSClient` you pass in match the transport's types (#247).
- 4614102: Fix the clients `SqsTransport` creates when it isn't given any (#466):

  - They use the region in `queueArn`, as the names of the queue and topics do. They used `awsRegion`, or else `AWS_REGION`, so requests failed when that was another region. A send-only bus with a `queueArn` now reads the account and region from it too, so it no longer needs `awsAccountId` and `awsRegion`, and ignores them if they differ.
  - With `withConcurrency()` above 50, handled messages are deleted straight away. The AWS SDK's limit of 50 connections had deletes wait for polls to end, which could take longer than the visibility timeout, so messages were handled twice. An `SQSClient` you pass in keeps its own limit: set `maxSockets` above the concurrency.
  - They're destroyed when the bus is disposed. Clients you pass in aren't.

  **Breaking:** the default `SNSClient` uses the region in `queueArn` too. If `resolveTopicArn` names topics in another region, pass an `SNSClient` for that region, or sends to them fail with `Invalid parameter: TopicArn`.

- bc380de: Only send replies from the SQS transport to SQS queues (#373). `ctx.reply()` sends to the `replyTo` of the request, which its sender sets, so a URL in it could otherwise have the bus send a signed request to any host.

  - The SQS transport accepts the name of a standard queue, a queue URL on an AWS host in any partition, and one on the endpoint its client sends requests to, such as LocalStack. It takes only the region, account and queue name from the address, and never connects to the address's own host.
  - The SQS transport keeps at most 10 clients for replies to queues in other regions, and destroys the one used longest ago when there are more.
  - A reply to any other address fails the message being handled with the new `ReturnAddressInvalid`, before the outgoing middleware runs and anything is sent or stored. `defaultRecoverability()` dead-letters it on the first failure.
  - `Transport` has a new optional `resolveReturnAddress(address)`, which checks a return address and returns the address to send to. That's the `destination` outgoing middleware sees and the transactional outbox stores.
  - A stored reply that fails with `ReturnAddressInvalid` when it's sent is kept and logged as an error, and doesn't pause the sending of other stored messages.

- 26d42c0: Fix retry delays near 12 hours, which SQS refused, so the message came back after the queue's `visibilityTimeout` instead (#468). SQS counts its limit of 12 hours from when it gets the request that receives the message, so `SqsTransport` now cuts a longer delay to what's left of it, less 30 seconds. For a message from a Lambda event, delays are cut to about 10 hours.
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
