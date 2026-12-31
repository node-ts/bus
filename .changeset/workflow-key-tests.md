---
'@node-ts/bus-test': minor
---

Add `workflowKeyTests()`, which checks a persistence that implements `insertWorkflowState()`: that a key never has two workflow instances, however many messages start it at once, with and without `withOutbox()`, that updates keep the key, and that a start doesn't wait long for one that's held. Its `holdIndexBuild` option checks that an unfinished index is refused.
