---
'@node-ts/bus-nestjs': minor
---

**Breaking:** `@BusHandler()`, `@BusWorkflow()`, `BusModule.forFeature()` and `BusModule.forFeatureAsync()` no longer compile for a message or workflow state with a field JSON can't restore, such as a `Date`, unless they're given `generatedTypes: true`. It says that the bus is given generated message types, and the application fails to start with `MessageTypesMissing` if it isn't. `BusFeatureOptions` is now a type rather than an interface. (#376)
