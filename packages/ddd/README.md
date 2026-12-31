# @node-ts/ddd

Domain-driven design (DDD) in TypeScript: aggregates that protect their own rules, saved in your own transaction, with the ORM or SQL you already use. If two people change one at once, neither overwrites the other. It has no dependencies, and needs no container or decorators. If other services have to hear what happened, [@node-ts/bus](https://node-ts.github.io/bus) tells them reliably, but you don't need it.

[![npm](https://img.shields.io/npm/v/@node-ts/ddd)](https://www.npmjs.com/package/@node-ts/ddd)

**[Documentation](https://node-ts.github.io/bus/ddd)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/ddd/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/ddd
```

## Usage

This runs on Postgres, with `npm i pg`. Save it as `order.mts`, and run it with the address of yours: `DATABASE_URL=postgres://… node order.mts`

<!-- <<< @/snippets/ddd/quick-start.ts -->

```ts
import {
  Aggregate,
  defineRepository,
  DomainEvent,
  type AggregateStore
} from '@node-ts/ddd'
import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'

// What can happen to an order
class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

interface OrderState {
  readonly id: string
  readonly status: 'open' | 'paid' | 'cancelled'
}

// The rules. Nothing here knows the database.
class Order extends Aggregate<OrderState, OrderCancelled> {
  static place({ id }: { id: string }): Order {
    return new Order({ id, status: 'open' })
  }

  cancel({ reason }: { reason: string }): void {
    if (this.state.status === 'paid') {
      throw new Error("A paid order can't be cancelled")
    }
    this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
  }
}

// What runs your queries: a client with a transaction open. A pool has a totalCount, so it's refused.
type Client = Pick<PoolClient, 'query'> & { readonly totalCount?: never }

// Your queries. An update only counts if nobody else saved the order since it was loaded.
const store: AggregateStore<OrderState, Client> = {
  async load(client, id) {
    const { rows } = await client.query(
      'select status, version from quick_start_orders where id = $1',
      [id]
    )
    return (
      rows[0] && {
        state: { id, status: rows[0].status },
        version: rows[0].version
      }
    )
  },
  async insert(client, { id, status }, version) {
    const { rowCount } = await client.query(
      'insert into quick_start_orders values ($1, $2, $3) on conflict do nothing',
      [id, status, version]
    )
    return rowCount === 1
  },
  async update(client, { id, status }, { from, to }) {
    const { rowCount } = await client.query(
      'update quick_start_orders set status = $2, version = $3 where id = $1 and version = $4',
      [id, status, to, from]
    )
    return rowCount === 1
  }
}

const orders = defineRepository({ name: 'Order', aggregate: Order, store })

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
await pool.query(
  'create table if not exists quick_start_orders (id text primary key, status text not null, version integer not null)'
)

// Your own transaction
const client = await pool.connect()
try {
  await client.query('begin')
  const id = randomUUID()
  await orders.add(client, Order.place({ id }))
  // Loads the order, cancels it and saves it
  const { state, events } = await orders.change(client, id, order =>
    order.cancel({ reason: 'Too expensive' })
  )
  await client.query('commit')
  console.log(`The order is ${state.status}`, events)
} catch (error) {
  await client.query('rollback')
  throw error
} finally {
  client.release()
}
await pool.end()
```

It works the same with Drizzle, Prisma, TypeORM and MongoDB: give `change()` the transaction that they give you. [Stores](https://node-ts.github.io/bus/ddd/stores) has the three queries for each, and tests that check them on your own database.

## With the bus

`change()` returns the order's events, but if your process stops before you've told anyone, they're lost. [@node-ts/bus](https://node-ts.github.io/bus) saves them in the same transaction as the order, and delivers them to other services after that, on the broker or database you already run:

```sh
npm i @node-ts/bus-core @node-ts/bus-messages @node-ts/bus-postgres
```

The order and its queries stay as they are. The repository says what to publish, and a message can change the order. `messages.ts` has [your messages](https://node-ts.github.io/bus/ddd/integration-events), and the [tutorial](https://node-ts.github.io/bus/ddd/tutorial/handlers) has every file:

<!-- <<< @/snippets/ddd/quick-start-bus.ts#bus -->

```ts
import { handlerFor } from '@node-ts/bus-core'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { busStore, defineRepository } from '@node-ts/ddd'
import * as messages from './messages.js'

export const orders = defineRepository({
  name: 'Order',
  aggregate: Order,
  // The same queries, in the transaction that the bus opens for each message
  store: busStore(store, postgresTransaction),
  // What other services are told. If you forget an event, it doesn't compile.
  publish: {
    OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id })
  }
})

export const cancelOrderHandler = handlerFor(
  messages.CancelOrder,
  async ({ orderId, reason }, _attributes, ctx) => {
    await orders.change(ctx, orderId, order => order.cancel({ reason }))
  }
)
```

If someone else changed the order in the meantime, the bus handles the message again. [Publishing events](https://node-ts.github.io/bus/ddd/integration-events) has the rest.

## Learn more

- [Domain-driven design](https://node-ts.github.io/bus/ddd): what it is, and when it's worth it
- [Tutorial](https://node-ts.github.io/bus/ddd/tutorial), from an empty folder to an order in Postgres, and then to the bus
- [Common mistakes](https://node-ts.github.io/bus/ddd/common-mistakes)
- [Upgrading from 0.2](https://node-ts.github.io/bus/ddd/upgrading): 1.0 is a rewrite
