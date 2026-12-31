---
'@node-ts/bus-postgres': minor
---

Store workflows that are started by a key (#518). The table of each one gets a `workflow_key` column and a unique index on it, which `bus provision` adds, to a table that's in use too. Other tables, and what's provisioned for them, stay as they are. If transactions keep the table locked, it fails with `WorkflowTableLocked` rather than hold up the workflow's messages. [Workflow keys](https://node-ts.github.io/bus/persistence/postgres#workflow-keys) has the details.
