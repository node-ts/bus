---
'@node-ts/bus-azure-service-bus': patch
'@node-ts/bus-cli': patch
'@node-ts/bus-core': patch
'@node-ts/bus-messages': patch
'@node-ts/bus-nestjs': patch
'@node-ts/bus-opentelemetry': patch
'@node-ts/bus-postgres': patch
'@node-ts/bus-rabbitmq': patch
'@node-ts/bus-redis': patch
'@node-ts/bus-sqs': patch
'@node-ts/bus-sqs-lambda': patch
'@node-ts/bus-test': patch
---

Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.
