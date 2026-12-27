---
'@node-ts/bus-core': minor
'@node-ts/bus-postgres': patch
'@node-ts/bus-mongodb': patch
'@node-ts/bus-test': patch
---

A workflow's `lookup` must give a string, number, bigint, boolean or Date, and finds the workflows whose field has the same value and type, on every persistence (#423).

- A Date or bigint now finds the field it was saved in, which holds its ISO string or digits.
- A message with any other type of value, such as an array or an object, finds no workflow. The bus logs a warning and ignores it for that workflow.
- The inbox handles a message whose `messageId` isn't a string without recording it, like one that has none.

**Breaking:**

- The compiler checks that a `lookup` returns the type of the field it maps to. Convert it in the lookup if it doesn't, e.g. `String(message.orderNumber)`.
- `PostgresPersistence` no longer finds a string by a number with the same digits, or the other way round.

See MIGRATING.md.
