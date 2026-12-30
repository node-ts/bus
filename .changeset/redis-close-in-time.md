---
'@node-ts/bus-redis': patch
---

When the bus' time to close is up, the connection that a read is waiting on is closed at once, so that it doesn't keep the process running for up to 3 seconds more (#383).
