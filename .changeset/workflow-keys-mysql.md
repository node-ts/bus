---
'@node-ts/bus-mysql': minor
---

Store workflows that are started by a key (#518). The table of each one has a `workflow_key` column and a unique index on it, which `bus provision` adds, to a table that's in use too. [Workflow keys](https://node-ts.github.io/bus/persistence/mysql#workflow-keys) has the details.
