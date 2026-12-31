# @node-ts/bus-core

The core of [@node-ts/bus](https://node-ts.github.io/bus), a service bus for Node.js: reliable events and sagas between TypeScript services, on the broker and database you already run. It has the message bus, message handlers, sagas (called workflows here), a transactional outbox, retries and delayed messages, with an in-memory transport and persistence for development and tests.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-core)](https://www.npmjs.com/package/@node-ts/bus-core)

**[Documentation](https://node-ts.github.io/bus/getting-started/installation)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-core/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-core @node-ts/bus-messages
```

[@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares your messages. That's all you need to run in memory. For a new service on a message broker, such as RabbitMQ or Amazon SQS, and a database, run `npm create @node-ts/bus-app` instead.

## Usage

This saga ships an order once it's paid for, or cancels it if it isn't paid for in time:

<!-- <<< @/snippets/order-saga.ts -->

```ts
import { Bus, defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'

const OrderPlaced = defineEvent('shop/order-placed')<{ id: string }>()
const OrderPaid = defineEvent('shop/order-paid')<{ id: string }>()
const PaymentOverdue = defineCommand('shop/payment-overdue')<{ id: string }>()

class OrderState extends WorkflowState {
  static readonly NAME = 'shop/order-state'
  readonly $name = OrderState.NAME
  id!: string
}

const orderSaga = defineWorkflow(OrderState)
  .startedBy(OrderPlaced, async ({ id }, _order, ctx) => {
    // The timeout: 5 seconds here, but it could be 30 days
    await ctx.send(PaymentOverdue({ id }), { deliverAfter: 5_000 })
    return { id } // Saved for the next step. If this throws, nothing is sent
  })
  // `lookup` reads the order's id from the event; `mapsTo` is the field it matches
  .when(OrderPaid, { lookup: e => e.id, mapsTo: 'id' }, (_e, order, ctx) => {
    console.log(`Shipping ${order.id}`)
    return ctx.complete()
  })
  // Needs no lookup: it comes back to the order that sent it
  .when(PaymentOverdue, (_command, order, ctx) => {
    console.log(`Cancelling ${order.id}, which wasn't paid for in time`)
    return ctx.complete()
  })

const bus = Bus.configure().withWorkflow(orderSaga).build()
await bus.initialize()
await bus.start()
await bus.publish(OrderPlaced({ id: 'order-1' }))
await bus.publish(OrderPlaced({ id: 'order-2' }))
await bus.publish(OrderPaid({ id: 'order-1' }))
```

Save it as `order.mts` and run it with `node order.mts`. It ships `order-1`, and cancels `order-2` after 5 seconds. It first warns that the timeouts are only in memory, and it keeps running, as a service does, until you press Ctrl+C.

Not every message needs a saga. A handler is a function for one type of message:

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

Register it with `Bus.configure().withHandler(reserveRoomHandler)`. [Handling messages](https://node-ts.github.io/bus/getting-started/handling-messages) has the files it imports, and a test of it.

Messages travel as JSON. To use Dates, Maps, Sets, bigints or classes in them, [generate message types](https://node-ts.github.io/bus/guide/serializers), which restore them with no decorators. A handler for a message that needs them doesn't compile until the bus has them, and the error names the fields.

The in-memory transport and persistence lose everything when the process stops. In production, add:

- **a transport**, which carries the messages: [@node-ts/bus-rabbitmq](https://www.npmjs.com/package/@node-ts/bus-rabbitmq), [@node-ts/bus-sqs](https://www.npmjs.com/package/@node-ts/bus-sqs), [@node-ts/bus-azure-service-bus](https://www.npmjs.com/package/@node-ts/bus-azure-service-bus), [@node-ts/bus-google-pubsub](https://www.npmjs.com/package/@node-ts/bus-google-pubsub), [@node-ts/bus-redis](https://www.npmjs.com/package/@node-ts/bus-redis), [@node-ts/bus-nats](https://www.npmjs.com/package/@node-ts/bus-nats) or [@node-ts/bus-postgres](https://www.npmjs.com/package/@node-ts/bus-postgres)
- **a persistence**, which stores sagas, delayed messages and the outbox: [@node-ts/bus-postgres](https://www.npmjs.com/package/@node-ts/bus-postgres), [@node-ts/bus-mysql](https://www.npmjs.com/package/@node-ts/bus-mysql) or [@node-ts/bus-mongodb](https://www.npmjs.com/package/@node-ts/bus-mongodb)

## Learn more

- [Messages and handlers](https://node-ts.github.io/bus/guide/messages), declared as classes or without
- [Workflows](https://node-ts.github.io/bus/guide/workflows), their [timeouts](https://node-ts.github.io/bus/guide/workflows/timeouts), and the [transactional outbox](https://node-ts.github.io/bus/guide/outbox)
- [Dates and classes in messages](https://node-ts.github.io/bus/guide/serializers), for how messages are restored
- [Transports](https://node-ts.github.io/bus/transports) and [persistence](https://node-ts.github.io/bus/persistence)

@node-ts/bus is an independent open source project. It isn't affiliated with, endorsed by or sponsored by the owners of the products named here or in its packages' keywords, whose names are trademarks of their respective owners.
