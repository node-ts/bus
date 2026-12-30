---
'@node-ts/bus-mongodb': patch
---

A process whose bus is disposed while MongoDB doesn't answer ends within about a second of the bus' time to close (#383). It stayed for a minute or more with a transaction open, and for up to 30 seconds while the driver was connecting.
