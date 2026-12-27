---
'@node-ts/bus-core': minor
---

`serializeError` is exported, for custom transports and persistence adapters to log errors with. It never throws, whatever the error contains, so logging one can't stop a message from being settled. The bus' own transports use it, so update them together with `@node-ts/bus-core` (#414).
