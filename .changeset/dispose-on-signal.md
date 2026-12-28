---
'@node-ts/bus-core': minor
---

A service on a real broker ends by itself after one Ctrl+C or `SIGTERM` (#447). The bus finishes the messages being handled and then disposes itself, where it only stopped before, so its connections kept the process running. A second signal ends the process at once, unless it arrives within a second of the first, since npm, nodemon and others can pass one Ctrl+C on several times.

- If something else listens for the signal, the bus logs a warning when it hasn't been disposed 5 seconds after it stopped.
- As process 1 of a container, a signal that arrives while the bus is connecting ends the process, where Linux ignored it.
- `stop()` on a bus that's stopping waits for that, and on one that's stopped or was never started it resolves. Before, it threw `InvalidBusState`, which could end a process that called it on a signal.

**Breaking:** the bus can't be used again after a signal, unless your application listens for that signal too. The bus then only stops, as before, and your application can send until it calls `bus.dispose()`. See `MIGRATING.md`.
