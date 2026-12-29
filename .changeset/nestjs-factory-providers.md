---
'@node-ts/bus-nestjs': patch
---

Find `@BusHandler()` and `@BusWorkflow()` classes provided under their class token by request-scoped or transient `useFactory` providers, as well as factories that inject a request-scoped provider. Each delivery still gets its own request scope, and decorated classes provided by a factory must use the class as their token.
