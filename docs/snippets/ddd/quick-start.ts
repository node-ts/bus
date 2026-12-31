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
