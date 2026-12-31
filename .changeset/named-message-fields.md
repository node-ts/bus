---
'@node-ts/bus-core': patch
'@node-ts/bus-messages': patch
---

The README, `AGENTS.md` and API reference declare messages with `defineCommand()` and `defineEvent()`, and name their fields where they're created, as in `ReserveRoom({ roomId, bookingId })` (#528). Message classes work as before.
