---
'@node-ts/bus-core': patch
---

A service no longer misses a `SIGTERM` or `SIGINT` that arrives just as `start()` is called (#465). It kept running and handling messages until it was killed, such as by Kubernetes after 30 seconds.
