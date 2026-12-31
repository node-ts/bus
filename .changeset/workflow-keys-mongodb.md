---
'@node-ts/bus-mongodb': minor
---

Store workflows that are started by a key (#518). The collection of each one gets a unique index on `key`, which `bus provision` adds, to a collection that's in use too. Other collections stay as they are. `initialize()` now also checks an index's `partialFilterExpression` where the bus needs one. [Workflow keys](https://node-ts.github.io/bus/persistence/mongodb#workflow-keys) has the details.
