---
'@node-ts/bus-core': minor
---

Start or continue a workflow by a key (#518). Give `startedBy` a mapping, and there's one instance for each order, customer or document, however many messages arrive at once:

```ts
defineWorkflow(OrderState).startedBy(
  OrderPlaced,
  { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'ignore' },
  async (_message, { orderId }, ctx) => ctx.send(new ChargeCard(orderId))
)
```

- `ifRunning` says what a message does when its key has a running instance: `'ignore'` it, or `'continue'` the instance with it, for messages that can arrive in any order. It works in class workflows too, whose `mapper.startedBy()` takes the mapping last.
- A completed instance keeps its key, so a late copy can't start it again. `ifCompleted: 'startNew'` starts another.
- `when` takes `ifNotFound: 'retry'`, which retries a message that arrives before its workflow has started, rather than ignoring it.
- A message without a usable key is dead-lettered with `WorkflowKeyInvalid`, and a handler that changes the key with `WorkflowKeyChanged`. No key is ever logged.
- A message whose key is held by one that's still being handled waits for a second at most, and is then tried again later. It's never dead-lettered for that.
- `testWorkflow()` follows the same rules.

Nothing changes for workflows without a key. To give one that's in use a key, update the persistence package too, and run `bus provision` with the new version before you start it. A custom persistence needs `insertWorkflowState()` for it, and is refused at startup without it. [One instance for each key](https://node-ts.github.io/bus/guide/workflows/creating-a-workflow#one-instance-for-each-key) has the rest.
