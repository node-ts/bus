# @node-ts/bus-opentelemetry

## 2.3.0

### Minor Changes

- 42d1523: Process spans say how the message was settled (#514). With a bus-core that has `withWideEvents()`, which you don't have to call, they get these attributes:

  - `node_ts_bus.message.outcome`: `handled`, `duplicate`, `retried`, `dead-lettered`, `set-aside`, `settlement-failed` or `abandoned`.
  - `node_ts_bus.message.retry_delay_ms` and `node_ts_bus.message.queue_time_ms`.
  - `node_ts_bus.message.abandoned_deliveries`, `node_ts_bus.message.lease_ended` and `node_ts_bus.settlement.error.type`, when they apply.
  - `node_ts_bus.fields.<name>` for each field that a handler adds with `ctx.addTelemetryFields()`.

  There are no new spans, and names, durations and statuses are the same. What changes is when a process span is exported: once its message is settled, rather than when its handling ends.

  - Middleware that flushes or reads spans after `await next()` no longer finds the process span of that message. Flush after `bus.dispose()` or `bus.receive()` has resolved instead.
  - While the broker takes long to settle a message, its span waits, until `dispose()` stops waiting at the latest. If the process is killed meanwhile, that span is lost.

- 42d1523: Messages no longer become part of a span that's active when `bus.start()` is called, such as a startup span (#508). It used to be the parent of each message that carries no trace context, and of every stored and recurring message sent, for as long as the bus ran. They now start traces of their own. This needs the bus-core of this release. `bus.receive()` still uses the active span.

## 2.1.0

### Patch Changes

- 9eb32a3: Compile with TypeScript's `exactOptionalPropertyTypes`: `SqsTransport` is a `Transport` again (update `@node-ts/bus-core`), and optional settings, and the attributes given to `send()`, `publish()` and `reply()`, can be passed as `undefined`. With the option on, spreading options over your own defaults, as in `{ timeoutMs: 1, ...options }`, now types those members as possibly `undefined`.

## 2.0.0

### Minor Changes

- 339f924: Add `@node-ts/bus-opentelemetry`, OpenTelemetry tracing and metrics for the bus (#264). `openTelemetry(options?)` returns middleware for `withMiddleware()` that records a PRODUCER span for each send or publish, a CONSUMER span for each message received, and an INTERNAL span for each handler or workflow, with errors recorded on the spans they fail. The W3C trace context is carried in each message's attributes, so a trace continues across services over any transport. It records `messaging.process.duration`, `messaging.client.sent.messages`, `messaging.client.consumed.messages`, `node_ts_bus.scheduled.messages` (delayed messages, once stored), `node_ts_bus.failed.messages` and `node_ts_bus.critical_time`, with names pinned to version 1.43.0 of the OpenTelemetry messaging semantic conventions. Its only dependency is `@opentelemetry/api`.

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
- Updated dependencies [a67d9cb]
- Updated dependencies [8a7c3f3]
- Updated dependencies [8a7c3f3]
- Updated dependencies [8a7c3f3]
- Updated dependencies [9477922]
- Updated dependencies [1b0b9da]
- Updated dependencies [6526bac]
- Updated dependencies [ab6063a]
- Updated dependencies [809e88a]
- Updated dependencies [c10a808]
- Updated dependencies [674720e]
- Updated dependencies [2be98fa]
- Updated dependencies [874d118]
- Updated dependencies [526a49b]
- Updated dependencies [7c0c781]
- Updated dependencies [2e6cf65]
- Updated dependencies [97b5d6f]
- Updated dependencies [ebc5ca5]
- Updated dependencies [8362a5d]
- Updated dependencies [3945647]
- Updated dependencies [97b5d6f]
- Updated dependencies [85d12f9]
- Updated dependencies [bd3b51e]
- Updated dependencies [90300b7]
- Updated dependencies [8a7c3f3]
- Updated dependencies [e888788]
- Updated dependencies [fda2f74]
- Updated dependencies [a35e050]
- Updated dependencies [e9b193a]
- Updated dependencies [d364118]
- Updated dependencies [2b03414]
- Updated dependencies [7e23496]
- Updated dependencies [7a9a212]
- Updated dependencies [b78d2aa]
- Updated dependencies [93e150d]
- Updated dependencies [c1b949a]
- Updated dependencies [8a7c3f3]
- Updated dependencies [38f56bf]
- Updated dependencies [8a7c3f3]
- Updated dependencies [339f924]
- Updated dependencies [33e17df]
- Updated dependencies [fe2c93b]
- Updated dependencies [8a7c3f3]
- Updated dependencies [5e28d0d]
- Updated dependencies [ce2cba4]
- Updated dependencies [7c0c781]
- Updated dependencies [9e5e621]
- Updated dependencies [ff89dd9]
- Updated dependencies [38f56bf]
- Updated dependencies [031105a]
- Updated dependencies [8362a5d]
- Updated dependencies [38f56bf]
- Updated dependencies [edf6634]
- Updated dependencies [437aa03]
- Updated dependencies [bc380de]
- Updated dependencies [a35e050]
- Updated dependencies [a35e050]
- Updated dependencies [68a4069]
- Updated dependencies [3e30f9b]
- Updated dependencies [b72419b]
- Updated dependencies [aa7096b]
- Updated dependencies [bc50d05]
- Updated dependencies [a35e050]
- Updated dependencies [edf6634]
- Updated dependencies [710bd96]
- Updated dependencies [622db44]
- Updated dependencies [bc50d05]
- Updated dependencies [fb4ede6]
- Updated dependencies [9854487]
  - @node-ts/bus-core@2.0.0
