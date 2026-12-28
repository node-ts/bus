---
'@node-ts/bus-core': minor
'@node-ts/bus-test': minor
---

**Breaking:** `bus.send()` and `bus.publish()` reject with `InvalidOperation` until `initialize()` has resolved, on every transport (#447). Before, the in-memory queue dropped the message, and RabbitMQ threw `TypeError: Cannot read properties of undefined (reading 'publish')`. `transportConnectionTests` checks it.
