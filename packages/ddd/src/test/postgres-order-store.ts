import { postgresTransaction } from '@node-ts/bus-postgres'
import { AggregateStore } from '../aggregate-store'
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

export const postgresOrderStore: AggregateStore<OrderState> = {
  load: async (ctx, id) => {
    const { rows } = await postgresTransaction(ctx).query<OrderRow>(
      'select id, status, lines, note, version from orders where id = $1',
      [id]
    )
    if (!rows.length) {
      return undefined
    }
    const { version, note, ...order } = rows[0]
    return { state: note === null ? order : { ...order, note }, version }
  },
  insert: async (ctx, { id, status, lines, note }, version) => {
    const { rowCount } = await postgresTransaction(ctx).query(
      `insert into orders (id, status, lines, note, version) values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [id, status, JSON.stringify(lines), note, version]
    )
    return rowCount === 1
  },
  update: async (ctx, { id, status, lines, note }, { from, to }) => {
    const { rowCount } = await postgresTransaction(ctx).query(
      `update orders set status = $2, lines = $3, note = $4, version = $5
       where id = $1 and version = $6`,
      [id, status, JSON.stringify(lines), note, to, from]
    )
    return rowCount === 1
  }
}
