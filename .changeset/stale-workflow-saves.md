---
'@node-ts/bus-core': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-mongodb': minor
'@node-ts/bus-test': minor
---

**Breaking:** `PostgresPersistence` and `MongodbPersistence` throw `WorkflowStateVersionConflict` from `@node-ts/bus-core` for workflow state that was saved elsewhere since it was read, instead of a `WorkflowStateNotFound` of their own (#444). The message is retried as before, and the conflict is logged once. With `withOutbox()`, `MongodbPersistence` also throws it when another open transaction has saved the state, with the driver's error as its `cause`. `workflowStateRoundTripTests` checks that a persistence throws it.
