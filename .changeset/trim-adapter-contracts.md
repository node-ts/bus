---
'@node-ts/bus-core': minor
'@node-ts/bus-azure-service-bus': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-redis': minor
'@node-ts/bus-sqs': patch
'@node-ts/bus-postgres': patch
'@node-ts/bus-mongodb': patch
'@node-ts/bus-test': minor
---

Give transports and persistence adapters only what they need (#423).

- A message whose retry the broker would always refuse is dead-lettered with the error of its handler, so its `bus-failure` header says why it failed.
- `SqsTransport` puts the `messageId` of a message it can't parse in its `bus-failure` header.
- `transportTests` checks that a message that can't be parsed is dead-lettered the first time it's read, that `initialize()` finds a missing topic or subscription, that a retry waits for its delay, and that a transport can be disposed twice. Opt out with `{ parsesMessages: false }` or `{ checksSubscriptions: false }`.
- The [custom transport](https://node-ts.github.io/bus/transports/custom) example dead-letters messages it can't parse, and checks its subscriptions at startup.

**Breaking:** this only affects custom adapters and code that calls an adapter's methods itself:

- `Transport.initialize()`, `provision()` and `prune()` get `handledMessageNames` and `topicIdentifiers` instead of the `handlerRegistry`. `initialize()` also gets `isHandled(message)`.
- `Transport.disconnect()` is removed. Transports close their connections in `dispose()`.
- `Transport.returnMessage()` may throw `MessageNotSendable` when the broker would refuse the retry however often it's tried, and the bus then calls `fail()`.
- `CoreDependencies` only has `loggerFactory` and `messageSerializer`, and `Persistence.prepare()` gets `PersistenceDependencies`, with only the `loggerFactory`.
- `MessageSerializer` is an interface, so a test can pass a plain object. The class is now `DefaultMessageSerializer`.
- `Persistence.getWorkflowState()` gets one `WorkflowStateQuery`, `{ workflowStateType, field, value, includeCompleted }`. The bus runs each message's lookup.

See MIGRATING.md.
