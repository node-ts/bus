---
'@node-ts/bus-core': minor
---

**Breaking:** `signal` and `addTelemetryFields()` are always there in the type of a handler's context, and `onSettled()` in that of middleware, as they were on a running bus (#535). Handlers can call `ctx.addTelemetryFields({ orderId })` without `?.`. Only a fake context that a test writes out by hand has to change: use `handlerContext()` or `workflowContext()`, which already have them.

See [Changes since 2.0](https://node-ts.github.io/bus/upgrading/v2#handler-contexts-always-have-signal-and-addtelemetryfields).
