---
'@node-ts/bus-core': minor
---

**Breaking:** `BusInstance`'s constructor is private, so new bus options no longer change a public signature (#390). Get a bus from `Bus.configure()...build()`. `BusInstance` is still exported: use it as a type, with `instanceof`, or as an injection token as before.
