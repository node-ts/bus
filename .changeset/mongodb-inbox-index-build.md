---
'@node-ts/bus-mongodb': patch
---

`initialize()` of a bus with `withOutbox()` or `withSchedule()` no longer accepts the inbox's unique index while MongoDB is still building it, when copies of a message could both be handled (#523). It throws `ResourcesNotProvisioned`. `bus provision` waits for the build. The check, and the one for the index on workflow keys, now reads from the primary if there is one, whatever the client's read preference is.
