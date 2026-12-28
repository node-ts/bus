---
'@node-ts/bus-mongodb': major
---

**Breaking, no migration:** workflow state keys are now stored with a lossless percent-encoding (`%` → `%25`, `$` → `%24`, `.` → `%2E`) at every depth, replacing the old `__` scheme that corrupted keys containing `__`. This version doesn't find workflow state saved by 1.x, and 1.x doesn't find this version's, so a service with workflows can't run both at once: **stop every 1.x instance first**. The [2.0 migration guide](https://github.com/node-ts/bus/blob/master/MIGRATING.md#node-tsbus-mongodb) has the steps, with a script that converts the state. `bus provision` fails with an index conflict until that's done.

Indexes now match the queries (`{ id, version }` and `data.<mapsTo>` for each mapping), and startup no longer drops indexes you added yourself (#282).
