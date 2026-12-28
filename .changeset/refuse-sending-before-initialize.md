---
'@node-ts/bus-core': minor
'@node-ts/bus-test': minor
---

**Breaking:** `bus.send()` and `bus.publish()` reject with `InvalidOperation` until `initialize()` has resolved, and once the bus is disposed, on every transport (#447). So does `bus.receive()`. Before, the in-memory queue dropped the message, and RabbitMQ threw `TypeError: Cannot read properties of undefined (reading 'publish')`. `transportConnectionTests` checks it.
