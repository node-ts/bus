---
'@node-ts/bus-test': minor
---

`transportTests()` takes `reportsUnreadableMessages: true`, to check that a transport reports messages it can't read to `withWideEvents()` (#514). It's off by default.
