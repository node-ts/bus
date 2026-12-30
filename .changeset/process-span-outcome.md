---
'@node-ts/bus-opentelemetry': minor
---

Process spans say how the message was settled (#514). With a bus-core that has `withWideEvents()`, which you don't have to call, they get these attributes:

- `node_ts_bus.message.outcome`: `handled`, `duplicate`, `retried`, `dead-lettered`, `set-aside`, `settlement-failed` or `abandoned`.
- `node_ts_bus.message.retry_delay_ms` and `node_ts_bus.message.queue_time_ms`.
- `node_ts_bus.message.abandoned_deliveries`, `node_ts_bus.message.lease_ended` and `node_ts_bus.settlement.error.type`, when they apply.
- `node_ts_bus.fields.<name>` for each field that a handler adds with `ctx.addTelemetryFields()`.

There are no new spans, and names, durations and statuses are the same. What changes is when a process span is exported: once its message is settled, rather than when its handling ends.

- Middleware that flushes or reads spans after `await next()` no longer finds the process span of that message. Flush after `bus.dispose()` or `bus.receive()` has resolved instead.
- While the broker takes long to settle a message, its span waits, until `dispose()` stops waiting at the latest. If the process is killed meanwhile, that span is lost.
