---
'@node-ts/bus-core': patch
---

`defineWorkflow()` handlers now compile when the workflow state contains recursive object types, directly, through arrays or through another type (#403). A misspelt field inside a recursive type is still reported at its path.
