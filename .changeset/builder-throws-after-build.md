---
'@node-ts/bus-core': major
---

**Breaking:** every `BusConfiguration` builder method now throws `BusAlreadyInitialized` when it's called after `build()`. `asSendOnly`, `withConcurrency`, `withContainer` and `withReceiver` used to be silently ignored at that point, as did the methods that `withMiddleware`, `withRecoverability` and `withInterruptSignals` replace. Configure the bus fully before calling `build()` (#275).
