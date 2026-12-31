# @node-ts/ddd

Domain-driven design (DDD) for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. This package saves an aggregate and publishes its domain events in one transaction, so neither is kept without the other, and notices when two people change one at once. It works with your own ORM or SQL, and needs no container or decorators.

[![npm](https://img.shields.io/npm/v/@node-ts/ddd)](https://www.npmjs.com/package/@node-ts/ddd)

**[Documentation](https://node-ts.github.io/bus/ddd)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/ddd/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/ddd @node-ts/bus-core @node-ts/bus-messages
```

[@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core) is the bus, which delivers the events. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages that other services get.

## Usage

This runs in memory. Save it as `order.mts` and run `node order.mts`:

<!-- <<< @/snippets/ddd/quick-start.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import { defineEvent } from '@node-ts/bus-messages'
import { Aggregate, defineRepository, inMemoryStore } from '@node-ts/ddd'

// What happened, in the words of this service
class OrderCancelled {
  readonly type = 'OrderCancelled'
}

interface OrderState {
  readonly id: string
  readonly status: 'open' | 'paid' | 'cancelled'
}

// The rules. Nothing here knows the bus or the database.
class Order extends Aggregate<OrderState, OrderCancelled> {
  cancel(): void {
    if (this.state.status === 'paid') {
      throw new Error("A paid order can't be cancelled")
    }
    this.record(new OrderCancelled(), { ...this.state, status: 'cancelled' })
  }
}

// What other services are told
const messages = {
  OrderCancelled: defineEvent('sales/order-cancelled')<{ orderId: string }>()
}

const orders = defineRepository<Order>({
  name: 'Order',
  aggregate: Order,
  store: inMemoryStore<OrderState>({ id: 'order-1', status: 'open' }),
  publish: {
    OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id })
  }
})

const bus = Bus.configure().withOutbox().build()
await bus.initialize()

// Loads the order, cancels it, saves it and publishes the event, in one transaction
const { status } = await bus.transaction(async ctx =>
  orders.change(ctx, 'order-1', order => order.cancel())
)
console.log(`The order is ${status}`)
await bus.dispose()
```

For a real database, write [a store](https://node-ts.github.io/bus/ddd/stores) of three queries, on Postgres, MongoDB, Prisma, Drizzle or TypeORM.

Upgrading from 0.2? 1.0 is a rewrite: see [what replaces each export](https://node-ts.github.io/bus/ddd/upgrading).

## Learn more

- [Domain-driven design](https://node-ts.github.io/bus/ddd): what it is, and when it's worth it
- [Tutorial](https://node-ts.github.io/bus/ddd/tutorial), from an empty folder to an order in Postgres
- [Common mistakes](https://node-ts.github.io/bus/ddd/common-mistakes)
