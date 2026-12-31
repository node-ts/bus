---
'@node-ts/bus-test': minor
---

Add `workflowKeyTests()`, which checks a persistence that implements `insertWorkflowState()`: that a key never has two workflow instances, however many messages start it at once, with and without `withOutbox()`.
