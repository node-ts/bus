---
'@node-ts/bus-mongodb': patch
---

A process whose bus is disposed while MongoDB doesn't answer, with a transaction open, ends within a second of the bus' time to close, instead of a minute or more later (#383).
