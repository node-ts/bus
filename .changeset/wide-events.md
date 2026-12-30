---
'@node-ts/bus-core': minor
---

Report each message a service handles as one wide event (#514): a single record with its name and ids, the handlers, the attempt, how long it waited and took, the messages it sent, any error, and how it ended. Pass it on to the logger or observability tool you already use, and sample it at high throughput:

```ts
Bus.configure().withWideEvents(event => logger.info(event), {
  // 1% of the successes, those that took over a second, and every failure
  sampleSuccesses: 0.01,
  slowerThanMs: 1_000
})
```

- Handlers, workflow handlers and middleware add fields of their own with `ctx.addTelemetryFields?.({ customerId })`. In tests, `handlerContext()`, `workflowContext()` and `testWorkflow()` keep them in `telemetryFields`.
- Middleware can find out how a message was settled with `context.onSettled?.(message => …)`, and choose the async context of what `bus.start()` leaves running with a `background` function.
- An event never holds a message's body, attributes or return address, or a workflow's state. The text of an error can hold anything that your code puts there.

Nothing changes for a bus that doesn't call `withWideEvents()`, and transports, persistences and fake contexts of your own still compile. A custom transport can call the `reportUnreadableMessage()` that `initialize()` is given, so that messages it can't read are reported too. [Wide events](https://node-ts.github.io/bus/guide/wide-events) has the rest.
