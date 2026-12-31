# Using @node-ts/bus

For coding agents that write an application on [@node-ts/bus](https://node-ts.github.io/bus), a service bus for Node.js 24 or later. To change the library itself, read the `CLAUDE.md` of its repository instead.

Version 2 differs a lot from version 1, so go by this file, the types and the docs rather than by memory:

- [llms.txt](https://node-ts.github.io/bus/llms.txt) lists every page. Each has a markdown version at its address with `.md` added, such as [guide/workflows.md](https://node-ts.github.io/bus/guide/workflows.md).
- The JSDoc in `node_modules/@node-ts/*/dist/**/*.d.ts` covers every option and error.

## Messages

A command asks one service to do something, and is sent. An event says what happened, and is published to any number of services. Messages are routed by their name, which has to be unique:

<!-- <<< @/snippets/messages/reserve-room.ts -->

```ts
import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

export const ReserveRoom = defineCommand('reservations/reserve-room')<{
  roomId: string
  bookingId: string
}>()
export type ReserveRoom = MessageOf<typeof ReserveRoom>

export const RoomReserved = defineEvent('reservations/room-reserved')<{
  roomId: string
  bookingId: string
}>()
export type RoomReserved = MessageOf<typeof RoomReserved>
```

Create a message by calling its definition with its fields, such as `ReserveRoom({ roomId, bookingId })`, without `new`. For its type, such as in a class handler, add `export type ReserveRoom = MessageOf<typeof ReserveRoom>`. A message that needs methods of its own can be [a class](https://node-ts.github.io/bus/guide/messages.md#as-a-class), with one object as its constructor's parameter.

## Handlers

Declare a handler with `handlerFor`, and send and publish through its context, `ctx`. When it resolves, what it sent goes out and the message is deleted. When it throws, what it sent is dropped, and the message is retried and in the end dead-lettered:

<!-- <<< @/snippets/handlers/reserve-room-handler.ts -->

```ts
import { handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from '../messages/reserve-room.js'
import { reservationService } from '../services/reservation-service.js'

export const reserveRoomHandler = handlerFor(
  ReserveRoom,
  async (command, _attributes, ctx) => {
    await reservationService.reserveRoom(command.roomId, command.bookingId)
    // Published once the handler resolves, and dropped if it throws
    await ctx.publish(
      RoomReserved({ roomId: command.roomId, bookingId: command.bookingId })
    )
  }
)
```

Register it with `Bus.configure().withHandler(reserveRoomHandler)`. Outside a handler, such as in an HTTP route, use `bus.send()` and `bus.publish()` once `bus.initialize()` has resolved. `bus.start()` begins handling messages.

To see what a service does with its messages, add `openTelemetry()` from `@node-ts/bus-opentelemetry`, or `withWideEvents()` for logs, and your own fields with `ctx.addTelemetryFields?.({ orderId })`. [Wide events](https://node-ts.github.io/bus/guide/wide-events.md) says which to choose.

In a NestJS app, `BusModule` has the bus: register handlers and workflows as [NestJS](https://node-ts.github.io/bus/guide/nestjs.md) says, not with `Bus.configure()`.

## Workflows

A workflow, or saga, handles several messages over time and saves its state between them. `@node-ts/bus-core` exports what it needs: `defineWorkflow`, `WorkflowState` and, for tests, `testWorkflow`. The state is a class:

<!-- <<< @/snippets/workflows/order-payment-state.ts#state -->

```ts
export class OrderPaymentState extends WorkflowState {
  static readonly NAME = 'my-app/orders/order-payment-state'
  readonly $name = OrderPaymentState.NAME

  orderId!: string
  status!: 'awaiting-payment' | 'paid' | 'shipped' | 'cancelled'
}
```

A handler gets the state as its second parameter, and returns the fields to change. Use a delayed message as the timeout of a step:

<!-- <<< @/snippets/timeouts.ts#workflow -->

```ts
export const TIME_TO_PAY_MS = 24 * 60 * 60 * 1_000

export const orderPaymentWorkflow = defineWorkflow(OrderPaymentState)
  .startedBy(OrderPlaced, async ({ orderId }, _state, ctx) => {
    // The timeout. It carries this instance's workflowId, so it comes back to
    // this instance only
    await ctx.send(PaymentTimedOut({ orderId }), {
      deliverAfter: TIME_TO_PAY_MS
    })
    return { orderId, status: 'awaiting-payment' as const }
  })
  .when(
    PaymentReceived,
    { lookup: event => event.orderId, mapsTo: 'orderId' },
    async ({ orderId }, _state, ctx) => {
      await ctx.send(ShipOrder({ orderId }))
      return { status: 'paid' as const }
    }
  )
  .when(OrderShipped, (_event, _state, ctx) =>
    ctx.complete({ status: 'shipped' })
  )
  // Handled like any other message, with the default mapping
  .when(PaymentTimedOut, async ({ orderId }, state, ctx) => {
    if (state.status !== 'awaiting-payment') {
      // Paid in time. The timeout can't be cancelled, so it ignores itself
      return
    }
    await ctx.send(CancelOrder({ orderId }))
    return ctx.complete({ status: 'cancelled' })
  })
```

- `lookup` and `mapsTo` find the instance by a field of the message. Without them, a message finds the instance that sent it, or that sent the command it answers.
- Register it with `withWorkflow()`.

## Tests

Test handlers and workflows without a bus, broker or mocking library, in any test runner. `handlerContext()` records what a handler sends:

<!-- <<< @/snippets/testing-handlers.ts -->

```ts
import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { deepStrictEqual } from 'node:assert'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { ReserveRoom, RoomReserved } from './messages/reserve-room.js'

// Works in any test runner. The context records what the handler
// sends and publishes, and sends nothing
const ctx = handlerContext()

await reserveRoomHandler.messageHandler(
  ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }),
  // Empty attributes and sticky attributes
  messageAttributes(),
  ctx
)

deepStrictEqual(ctx.published, [
  {
    message: RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' }),
    options: {}
  }
])
```

`testWorkflow()` runs a workflow, with a clock that the test moves:

<!-- <<< @/snippets/timeouts.ts#test -->

```ts
// In a test, with any test runner. The scenario's clock is moved on by hand, so
// the test doesn't wait a day for the timeout
const scenario = testWorkflow(orderPaymentWorkflow)

const placed = await scenario.when(
  OrderPlaced({ orderId: 'order-1', amount: 120 })
)
deepStrictEqual(placed.sent, [
  {
    message: PaymentTimedOut({ orderId: 'order-1' }),
    options: { deliverAfter: TIME_TO_PAY_MS }
  }
])

// Delivers the timeout to the instance that sent it
const [timedOut] = await scenario.advanceTime(TIME_TO_PAY_MS)
deepStrictEqual(
  timedOut.sent.map(sent => sent.message),
  [CancelOrder({ orderId: 'order-1' })]
)
strictEqual(timedOut.state?.status, 'cancelled')
```

To test with a bus, give it an `InMemoryQueue` as its transport and wait with `await queue.idle()`, not a sleep.

## Common mistakes

- **Not provisioning.** A bus creates nothing when it starts. After adding a message, handler or workflow, run `npx bus provision <module>`, from `@node-ts/bus-cli`. `ResourcesNotProvisioned` means that this wasn't done: don't turn the check off. `withAutoProvision()` is for development and tests.
- **Not listing what the bus sends.** Add each message that it sends and doesn't handle to `withSentMessages()`, or its topic isn't created.
- **Dates and classes in messages.** Messages are JSON. A handler for one with a `Date`, `Map` or class doesn't compile until you [generate message types](https://node-ts.github.io/bus/guide/serializers/message-types.md) and pass them to `withMessageTypes()`, before the handlers. Don't cast the error away. Generate them again when a message changes.
- **Logic in the constructor of a message class.** It isn't run when a message is received.
- **Assuming a message arrives once, or in order.** Make handlers idempotent, or use `withOutbox()`, which skips copies, and saves your data in the same transaction when you write it with `postgresTransaction(ctx)`, `mysqlTransaction(ctx)` or `mongoSession(ctx)`.
- **Starting a workflow twice.** `startedBy(Message, handler)` starts an instance for each message, so two for one order start two. For one instance per order, [give it a key](https://node-ts.github.io/bus/guide/workflows/creating-a-workflow.md#one-instance-for-each-key): `startedBy(Message, { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'ignore' }, handler)`, or `'continue'` if several messages can start it, in any order.
- **Not awaiting `ctx.send()` or `ctx.publish()`.** What's sent after the handler has resolved is outside its outbox, and is dropped if a handler failed.
- **Catching an error and only logging it.** The bus then takes the message as handled. Let it throw to have it retried, or call `ctx.failMessage()` if retrying can't help.
- **Changing workflow state in place.** Return the changes instead.
- **Expecting a timeout to be cancelled.** It still arrives, so check in its handler whether it's still needed.
- **Waiting for a reply.** There's no request that waits. Handle the reply in a [workflow](https://node-ts.github.io/bus/guide/workflows/request-reply.md).
- **Running in production in memory.** Without `withTransport()` and `withPersistence()`, everything is lost when the process stops.
- **Renaming a message or a field that's in use.** Messages from the old version can still be on the queue. [Changing a message](https://node-ts.github.io/bus/guide/messages/changing-a-message.md) has the steps.
