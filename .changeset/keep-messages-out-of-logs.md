---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-mongodb': patch
'@node-ts/bus-postgres': patch
'@node-ts/bus-test': minor
---

**Breaking:** no log at any level holds a message's body, attributes, sticky attributes, return address or raw broker message, or a workflow's state (#444). Logs have the message's name, its id, how many attempts failed and the error instead. Update anything that reads those logs.

- A message that isn't JSON, or is JSON but not an object, fails with the new `ReceivedMessageInvalid`, which doesn't quote it as the `SyntaxError` before it did. A body of `null` is dead-lettered on every transport.
- Errors no longer hold what the database quoted from a message or workflow state that it couldn't store.
- `transportTests` and `workflowStateRoundTripTests` in `@node-ts/bus-test` check what your adapter logs.
