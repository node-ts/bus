---
'@node-ts/bus-opentelemetry': minor
---

Process spans say how the message was settled (#514). With a bus-core that has `withWideEvents()`, which you don't have to call, they get these attributes:

- `node_ts_bus.message.outcome`: `handled`, `duplicate`, `retried`, `dead-lettered`, `set-aside`, `settlement-failed` or `abandoned`.
- `node_ts_bus.message.retry_delay_ms` and `node_ts_bus.message.queue_time_ms`.
- `node_ts_bus.message.abandoned_deliveries`, `node_ts_bus.message.lease_ended` and `node_ts_bus.settlement.error.type`, when they apply.
- `node_ts_bus.fields.<name>` for each field that a handler adds with `ctx.addTelemetryFields()`.

There are no new spans, and names, durations and statuses are the same. A process span is exported once its message is settled, a moment later than before, with the time its handling ended.
