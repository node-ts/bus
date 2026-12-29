---
'@node-ts/bus-core': minor
'@node-ts/bus-mongodb': patch
'@node-ts/bus-postgres': patch
---

**Breaking:** `PostgresPersistence` and `MongodbPersistence` refuse a workflow state that would be stored in one of the bus' own tables or collections, such as one named `inbox` or `Inbox` (#461). On MongoDB only its first instance was saved, and on Postgres provisioning failed with an error that didn't say why. `provision()`, including a dry run, and `initialize()` now throw the new `WorkflowStateNameReserved`, before anything is created or connected. The names of the tables of `PostgresTransport` are reserved too, whichever transport the bus uses. Names such as `my-app/inbox` aren't affected. See `MIGRATING.md` for the names, and what to do with state that 1.x stored under one.
