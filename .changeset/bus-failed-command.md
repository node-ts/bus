---
'@node-ts/bus-cli': minor
---

`bus failed list`, `bus failed replay` and `bus failed remove` work on the stored messages a bus has parked (#410), without printing their bodies, attributes or addresses. `bus failed list --check` exits with `3` if there are any.
