---
'@node-ts/bus-cli': patch
---

`bus provision`, `bus prune` and `bus failed` can load a bus that's exported with `export default` from a module that's compiled to CommonJS. They failed, saying that the default export isn't a bus configuration.
