import { postgresTransaction } from '@node-ts/bus-postgres'
import { AggregateStore } from '@node-ts/ddd'
import { OrderState } from './order.js'

// #region store
export const orderStore: AggregateStore<OrderState> = {
  async load(ctx, id) {
    const { rows } = await postgresTransaction(ctx).query(
      'select id, lines, status, note, version from orders where id = $1',
      [id]
    )
    if (rows.length === 0) {
      return undefined
    }
    const { version, note, ...order } = rows[0]
    // An order without a note has no `note` at all
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(ctx, { id, lines, status, note }, version) {
    const { rowCount } = await postgresTransaction(ctx).query(
      `insert into orders (id, lines, status, note, version)
       values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [id, JSON.stringify(lines), status, note, version]
    )
    return rowCount === 1
  },

  async update(ctx, { id, lines, status, note }, { from, to }) {
    const { rowCount } = await postgresTransaction(ctx).query(
      `update orders set lines = $2, status = $3, note = $4, version = $5
       where id = $1 and version = $6`,
      [id, JSON.stringify(lines), status, note, to, from]
    )
    return rowCount === 1
  }
}
// #endregion store
