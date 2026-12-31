import { postgresTransaction } from '@node-ts/bus-postgres'
import type { AggregateStore } from '@node-ts/ddd'
import type { OrderState } from './order.js'

export const orderStore: AggregateStore<OrderState> = {
  async load(ctx, id) {
    const { rows } = await postgresTransaction(ctx).query(
      'select id, lines, status, version from orders where id = $1',
      [id]
    )
    if (rows.length === 0) {
      return undefined
    }
    const { version, ...state } = rows[0]
    return { state, version }
  },

  async insert(ctx, { id, lines, status }, version) {
    const { rowCount } = await postgresTransaction(ctx).query(
      `insert into orders (id, lines, status, version) values ($1, $2, $3, $4)
       on conflict do nothing`,
      [id, JSON.stringify(lines), status, version]
    )
    return rowCount === 1
  },

  async update(ctx, { id, lines, status }, { from, to }) {
    const { rowCount } = await postgresTransaction(ctx).query(
      `update orders set lines = $2, status = $3, version = $4
       where id = $1 and version = $5`,
      [id, JSON.stringify(lines), status, to, from]
    )
    return rowCount === 1
  }
}
