---
'@node-ts/bus-core': minor
'@node-ts/bus-azure-service-bus': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-redis': minor
'@node-ts/bus-sqs': patch
'@node-ts/bus-postgres': patch
'@node-ts/bus-mongodb': patch
'@node-ts/bus-test': patch
---

Give transports and persistence adapters only what they need (#423).

- A message whose retry the broker would always refuse is dead-lettered with the error of its handler, so its `bus-failure` header says why it failed. `RabbitMqTransport` used to write its own error there, for a message whose headers leave no room to count another attempt.
- The [custom transport](https://node-ts.github.io/bus/transports/custom) example dead-letters messages it can't parse, and checks its subscriptions at startup.

**Breaking:** this only affects custom adapters and code that calls an adapter's methods itself:

- `Transport.initialize()`, `provision()` and `prune()` get `handledMessageNames` and `topicIdentifiers` instead of the `handlerRegistry`. `initialize()` also gets `isHandled(message)`, and no longer gets `messageNames`. `prune()` no longer gets `sendOnly` or `sendsAnyMessage`.
- `Transport.disconnect()` is removed. Transports close their connections in `dispose()`.
- `Transport.returnMessage()` may throw `MessageNotSendable` when the broker would refuse the retry however often it's tried, and the bus then calls `fail()`.
- `CoreDependencies` only has `loggerFactory` and `messageSerializer`.
- `Persistence.getWorkflowState()` gets one `WorkflowStateQuery`, `{ workflowStateType, field, value, includeCompleted }`. The bus runs each message's lookup. `PersistedWorkflow` has `lookupFields` instead of `messageWorkflowMappings`.

See MIGRATING.md.
