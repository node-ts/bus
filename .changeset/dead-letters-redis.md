---
'@node-ts/bus-redis': minor
---

`RedisTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. Its user then also needs `+xrange` and `+xrevrange`.
