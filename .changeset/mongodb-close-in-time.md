---
'@node-ts/bus-mongodb': patch
---

A process whose bus is disposed while MongoDB doesn't answer ends sooner (#383). With a transaction open, it stayed for a minute or more. Now it ends within about a second of the bus' time to close, unless the driver is making a connection at that moment, which it gives up on after 30 seconds. To shorten that, set `connectTimeoutMS` in the connection string, such as `connectTimeoutMS=5000`, or call `process.exit()` after `dispose()`.
