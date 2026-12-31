---
'@node-ts/bus-mongodb': patch
---

`initialize()` of a bus with `withOutbox()` or `withSchedule()` no longer accepts the inbox's unique index while MongoDB is still building it, when copies of a message could both be handled (#523). It throws `ResourcesNotProvisioned`. `bus provision` waits for the build.
