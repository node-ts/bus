---
'@node-ts/bus-mongodb': minor
---

Support version 8 of the `mongodb` driver, next to 7.9.1 or later (#451). `npm i @node-ts/bus-mongodb` installs 8, or shares the copy of an application that already has 7.9.1 or later. An application on an earlier version gets a second copy until it upgrades, and so can one that uses pnpm, Yarn 1 or Mongoose: the [installation docs](https://node-ts.github.io/bus/persistence/mongodb#installation) say how to keep one. A client from another copy of the driver no longer makes a concurrent copy of a message fail instead of waiting, or conflicts throw the driver's error instead of `WorkflowStateVersionConflict` or `TransactionRolledBack`.
