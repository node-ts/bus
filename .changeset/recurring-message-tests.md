---
'@node-ts/bus-test': minor
---

Add `recurringMessageTests(createPersistence)`, a suite for persistences that support `withSchedule()` (#385). With a script that calls `runScheduledService()`, it also kills a process as it sends. `runUntilKilled()` passes what the script sent to its `onMessage`.
