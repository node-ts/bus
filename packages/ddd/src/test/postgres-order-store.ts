import { postgresTransaction } from '@node-ts/bus-postgres'
import { PoolClient } from 'pg'
import { AggregateStore } from '../aggregate-store'
import { contextStore } from '../context-store'
import { OrderState } from './order'

export const CREATE_ORDERS = `create table orders (
  id text primary key,
  status text not null,
  lines jsonb not null,
  note text,
  version integer not null
)`

interface OrderRow extends Omit<OrderState, 'note'> {
  note: string | null
  version: number
}

export const postgresOrderStore: AggregateStore<
  OrderState,
  Pick<PoolClient, 'query'>
> = {
  load: async (client, id) => {
    const { rows } = await client.query<OrderRow>(
      'select id, status, lines, note, version from orders where id = $1',
      [id]
    )
    if (!rows.length) {
      return undefined
    }
    const { version, note, ...order } = rows[0]
    return { state: note === null ? order : { ...order, note }, version }
  },
  insert: async (client, { id, status, lines, note }, version) => {
    const { rowCount } = await client.query(
      `insert into orders (id, status, lines, note, version) values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [id, status, JSON.stringify(lines), note, version]
    )
    return rowCount === 1
  },
  update: async (client, { id, status, lines, note }, { from, to }) => {
    const { rowCount } = await client.query(
      `update orders set status = $2, lines = $3, note = $4, version = $5
       where id = $1 and version = $6`,
      [id, status, JSON.stringify(lines), note, to, from]
    )
    return rowCount === 1
  }
}

/** The same, in the transaction of the bus */
export const postgresContextStore = contextStore(
  postgresOrderStore,
  postgresTransaction
)
