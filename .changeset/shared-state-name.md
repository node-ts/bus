---
'@node-ts/bus-core': minor
'@node-ts/bus-mongodb': patch
---

**Breaking:** two workflows can no longer share a state class, or have states with the same `$name` (#457). They found and changed each other's instances, and with `withOutbox()` neither finished when both handled a message. `provision()` and `initialize()` now throw `WorkflowNameAlreadyRegistered` for class workflows too, before anything is created or connected. The error names both workflows, with the messages that start them in case the class names were minified, and the `$name`. See `MIGRATING.md` for how to find them and what to do about running workflows.

**Breaking:** the `$name` of a workflow state must be a field, such as `readonly $name = 'my-app/order-state'`, or set in the constructor. A getter, accessor or prototype property compiles, but isn't saved with the state, so messages didn't find its instances. `defineWorkflow()`, and `provision()` or `initialize()` for a class workflow, now throw the new `WorkflowStateNameNotField`, before any message is received.

`MongodbPersistence` no longer finds the state of another workflow whose `$name` differs only in case or in removed characters, such as `@acme/orders` and `acme/orders`, which share a collection.
