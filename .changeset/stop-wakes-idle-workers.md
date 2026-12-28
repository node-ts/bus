---
'@node-ts/bus-core': patch
---

`stop()` no longer waits up to half a second for a worker that's waiting to read an empty queue again (#444).
