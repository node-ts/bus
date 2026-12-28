---
'@node-ts/bus-core': minor
---

A service on a real broker ends by itself after one Ctrl+C or `SIGTERM` (#447). The bus finishes the messages being handled and then disposes itself, where it only stopped before, so its connections kept the process running. A second signal ends the process at once, unless it arrives within a second of the first, since npm, nodemon and others can pass one Ctrl+C on several times.

**Breaking:** the bus can't be used again after a signal, unless your application listens for that signal too. The bus then only stops, as before, and your application can send until it calls `bus.dispose()`. See `MIGRATING.md`.
