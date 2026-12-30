# @node-ts/bus-sqs-lambda

## 2.1.0

### Patch Changes

- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.
- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
- Updated dependencies [7bef0ae]
- Updated dependencies [9eb32a3]
- Updated dependencies [6e2f087]
- Updated dependencies [888bf79]
  - @node-ts/bus-messages@2.1.0
  - @node-ts/bus-sqs@2.1.0

## 2.0.0

### Major Changes

- 8a7c3f3: **Breaking:** Node.js 24 is now the minimum supported runtime (`engines.node >=24`). The packages are compiled against `@tsconfig/node24` (ES2024), and their dependencies have been upgraded to current versions (#279).

  Every `@node-ts/bus` package is released as 2.0.0, and the adapters now peer on `@node-ts/bus-core` `^2.0.0`, so upgrade them together. See the [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md).

### Minor Changes

- 8362a5d: **Breaking:** each package now has an `exports` map, so only the package root can be imported. Deep imports such as `@node-ts/bus-core/dist/...` now fail with `ERR_PACKAGE_PATH_NOT_EXPORTED`, so import from the package root instead (see [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md)). Each package also ships an ES module entry for `import`, with its own types, next to the CommonJS entry for `require`. The ES module entry re-exports the CommonJS build, so an app that uses both gets the same classes and singletons (#246).
- d364118: Keep messages that have no handler, so a rolling deployment doesn't lose a new message that an old instance reads first (#371).

  **Breaking:** a message the bus has no handler for is no longer deleted. It fails with a new `HandlerNotRegistered` error, so the recoverability policy retries it, for about 41 minutes by default, then moves it to the dead letter queue. This includes messages without a `$name` that no custom handler matches, replies the requester doesn't handle, and records in a Lambda batch, which now fail. A queue that's still subscribed to messages the service no longer handles will start to fill its dead letter queue: `MIGRATING.md` says how to find and remove those subscriptions before you upgrade. A workflow's `when` handler that matches no instance still deletes the message.

  `withUnhandledMessages({ discard })` deletes them instead: `true` for all of them, or a function that picks which, such as by `$name`, which may be missing. Anything else throws `UnhandledMessagesOptionsInvalid`. The bus logs a warning the first time it deletes a message of each name, for up to 1,000 names.

  The bus logs one warning for each message name with no handler, instead of an error for each message, and another every 100 attempts at a message that a policy keeps retrying. `InMemoryQueue` still drops messages with no handler, now including replies, which it warns about.

  A message named after a property every object has, such as `constructor` or `toString`, is now treated as one with no handler, rather than failing with a `TypeError`.

  **Breaking:** `transportTests` in `@node-ts/bus-test` checks that a message with no handler is retried and then dead-lettered.

- 2b03414: `BusSqsLambdaReceiver` no longer has successful records handled again when another record in the batch fails (#395). Without `reportBatchItemFailures`, it deletes the records that were handled from the transport's queue before it fails the invocation, so only the failed ones are delivered again. A delete that fails is logged and doesn't hide the handler's error. On a FIFO queue, handled records that follow a failed one in the same message group are kept, so the group is still handled again in order.

  `Receiver.toReceiveResult(failures, batch)` is also given a `ReceivedBatch` with the `handled` messages and `deleteMessages(messages)`, for receivers whose host retries the whole batch. It only deletes handled messages: any other is logged and kept.

- 5e28d0d: Add a configurable recoverability policy and failure metadata on dead-lettered messages (#262):

  - `withRecoverability(policy)` sets a plain function of the failure (`error`, `message`, `attributes`, `failedAttempts`) that returns `retry(delay)` or `deadLetter()`. `defaultRecoverability({ maxAttempts = 10, delay = exponentialBackoff(), unrecoverable = [] })` builds the default, with the same exponential delays as before. A message that fails with an `unrecoverable` error, found anywhere in the handler errors with `causedBy()`, is dead-lettered on its first failure.
  - Every dead-lettered message carries a `bus-failure` header with its error's name, message and stack (truncated), `failedAttempts`, `endpoint`, `messageId` and `failedAt`. Read it with `fromFailureHeader()`. RabbitMQ writes it as an AMQP header, SQS as an SQS message attribute, and `InMemoryQueue` in the raw message's headers. Transports reserve the name, and also add it to messages they dead-letter because they can't be parsed.
  - The bus settles each message exactly once, after handling finishes. `failMessage()` now dead-letters the message once handling finishes and is never retried, even if the handler then throws: on RabbitMQ, failing a message and then throwing used to dead-letter a copy and retry it as well, on every attempt. `returnMessage()` followed by a throw no longer returns the message twice. **Breaking:** a handler that calls `failMessage()` or `returnMessage()` now has its sends dropped and, in a workflow, its state changes not saved, even if it then resolves, as when it throws. The outgoing middleware rejects a `bus-failure` header on every transport, and a policy that returns anything but `retry()` with a finite delay or `deadLetter()` dead-letters the message. `retry()` clamps its delay between 0 and `MAX_RETRY_DELAY`.
  - `BusSqsLambdaReceiver`, and any receiver, applies the policy: a retried record's visibility is set to the policy's delay and it's reported to Lambda as failed, and a dead-lettered record is moved to the dead letter queue and reported as handled. `TransportMessage.failedAttempts` comes from the record's receive count.
  - The SQS transport's `maxReceiveCount` default is raised from 10 to 15, so the queue's redrive policy is only a backstop for messages that crash the process. Queues created with the old default are updated when they're provisioned.
  - The RabbitMQ transport leaves its `failedAttempts` header off dead-lettered messages, so a message moved back with a shovel gets all its attempts again.
  - `transportTests` checks that `failedAttempts` counts up, that a message is dead-lettered at the policy's `maxAttempts`, that an unrecoverable error is dead-lettered on its first failure, and that every dead-lettered message has its `bus-failure` metadata.

  **Breaking:** `withRetryStrategy()`, `RetryStrategy`, `DefaultRetryStrategy` and `CoreDependencies.retryStrategy` are removed; use `withRecoverability()`. The `maxRetries` option of `RabbitMqTransport` and `InMemoryQueue` is removed; use `defaultRecoverability({ maxAttempts })`. The `Transport` contract changes: `TransportMessage` has a required `failedAttempts`, `returnMessage(message, delay)` takes the delay from the bus and never dead-letters, and `fail(message, failure)` takes the failure metadata and must remove the message from the service queue, since the bus no longer deletes it afterwards. `readAllFromDeadLetterQueue` in `transportTests` must return each message's `failure`.

- 8a7c3f3: Add opt-in partial batch failure reporting: `new BusSqsLambdaReceiver({ reportBatchItemFailures: true })` returns `{ batchItemFailures }` for records that threw or were returned with `bus.returnMessage()`, so Lambda only retries those. Without it, the first failure is rethrown after the whole batch has been handled, and the records that were handled are deleted. `bus.returnMessage()` now works from Lambda.

  The unrelated `aws-lambda` CLI and the unused `@aws-sdk/client-sqs` and `uuid` runtime dependencies are removed. Install `@types/aws-lambda` yourself if you use the typings (#278).

- 710bd96: Messages that can't be read are no longer lost, and no longer fail the messages around them (#374).

  **Breaking:** `SqsTransport` moves a message without an SNS envelope, such as an S3 notification sent straight to the queue, to the dead letter queue instead of deleting it, so these messages can now build up there. Its body and attributes are unchanged, and its failure metadata has a `SnsEnvelopeMissing` error.

  **Breaking:** `BusSqsLambdaReceiver` reads each record of a batch on its own. One that can't be read fails with an `UnreadableSqsRecord` error, and the others are handled. It used to fail the whole batch before any record was handled. `receive()` no longer throws for such a record, so a receiver that wraps or extends it gets a message with a `readError` and a placeholder `domainMessage`.

  `TransportMessage` gains an optional `readError`, which any `Receiver` can set to fail only a message it can't read.

  `SqsTransport` can now dead-letter messages, unreadable or failed, that SQS rejected on every attempt: those from a FIFO queue, which keep their message group, and those that the failure metadata takes over a limit such as the maximum message size, which are sent without it.

### Patch Changes

- 874d118: Provision infrastructure at deploy time, not when the service starts (#333). A bus no longer creates anything at `initialize()`: it checks, with read-only calls, that the queues, topics, subscriptions, exchanges, tables and indexes it needs exist, and throws `ResourcesNotProvisioned` naming each missing one and how to fix it. Services can run with only the permissions to send, receive and store.

  - `bus provision <module>` in `@node-ts/bus-cli` builds the `BusConfiguration` a module exports (its default export, or `--export <name>`, as a configuration or a sync or async function returning one) and provisions it, without initializing or starting it. `--dry-run` prints the plan without connecting, `--permissions` adds each adapter's runtime permissions (an IAM policy for SQS and SNS, vhost permissions for RabbitMQ, grants for Postgres, privileges for MongoDB), and `--json` prints a versioned report described by the exported `ProvisionReport` type.
  - `bus.provision({ dryRun? })` does the same from code, and returns a `ProvisioningPlan` for each adapter. `Transport` and `Persistence` have a new optional `provision()`. Provisioning is idempotent, and creates a topic or exchange for every message in the bus' message types as well as those it handles, so a send-only service provisions the topics it publishes to.
  - `withAutoProvision()` provisions at `initialize()`, for local development and tests, and lets transports create topics or exchanges they find missing when sending. `withResourceVerification(false)` turns the startup check off.
  - A scheduler's runtime permissions allow publishing to any topic or exchange (with SQS, narrowed to `resolveTopicName`'s fixed prefix when it has one), since it sends every service's scheduled messages. RabbitMQ's runtime permissions include what its passive declares need from RabbitMQ 4.3.1, and a check the broker refuses throws the new `RabbitMqResourceCheckRefused`.
  - The SQS queue policy is only set by provisioning, and `verifyQueuePolicy: true` checks it at startup. Custom handler topics are subscribed to but never created, and SQS checks at most 10 resources at a time. The RabbitMQ retry queues are provisioned with the service queue, and the transport checks an exchange or retry queue exists before its first send, so a message isn't silently dropped.
  - `@node-ts/bus-test`'s suites provision their buses with `bus.provision()`, then initialize them without provisioning.

  **Breaking:** nothing is created at startup unless the bus is configured with `withAutoProvision()`: run `bus provision` when you deploy, or add `withAutoProvision()` for local development and tests. bus-sqs's `autoProvision` option is removed. `Persistence.initializeWorkflow()` is removed: a custom persistence creates its storage in `provision({ workflows, dryRun })` and gets the workflows in `initialize({ workflows, verifyResources })`. `Transport.initialize()` gets `verifyResources` and `autoProvision`, and must create nothing unless `autoProvision` is set. See MIGRATING.md.

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- 2e6cf65: The docs have moved to https://node-ts.github.io/bus. Each package's `homepage` and README now link there instead of bus.node-ts.com (#250).
- 3945647: Every package README now has the same short shape: installation with its required peers, a minimal example that's type checked with the docs and runs as it is in an ES module, an adapter's configuration table, and links to the docs at https://node-ts.github.io/bus for the rest. The guides that were in the READMEs have moved to the docs (#255). The `persistentMessages` option of `RabbitMqTransportConfiguration` and the `deadLetterQueueName` option of `SqsTransportConfiguration` now document their defaults (`true` and `dlq`).
- Updated dependencies [a67d9cb]
- Updated dependencies [8a7c3f3]
- Updated dependencies [8a7c3f3]
- Updated dependencies [8a7c3f3]
- Updated dependencies [9477922]
- Updated dependencies [1b0b9da]
- Updated dependencies [6526bac]
- Updated dependencies [ab6063a]
- Updated dependencies [809e88a]
- Updated dependencies [7a9a212]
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
- Updated dependencies [8a7c3f3]
- Updated dependencies [1cf6d4c]
- Updated dependencies [97b5d6f]
- Updated dependencies [8a7c3f3]
- Updated dependencies [4614102]
- Updated dependencies [a491199]
- Updated dependencies [bc380de]
- Updated dependencies [26d42c0]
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
  - @node-ts/bus-sqs@2.0.0
  - @node-ts/bus-messages@2.0.0
