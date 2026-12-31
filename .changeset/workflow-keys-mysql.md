---
'@node-ts/bus-mysql': minor
---

Store workflows that are started by a key (#518). Their keys are in a table of their own, `bus_instance_keys`, which `bus provision` creates. The tables of workflows that are in use stay as they are. [Workflow keys](https://node-ts.github.io/bus/persistence/mysql#workflow-keys) has the details, and how to free a key.
