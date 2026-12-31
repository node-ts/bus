import type { AggregateStore } from '@node-ts/ddd'
import type { PoolClient } from 'pg'
import type { OrderState } from './order.js'

/**
 * All that the store needs of a transaction. A pool has a `totalCount`, so it's refused: each of its queries can run on
 * another connection, outside your transaction.
 */
export type Client = Pick<PoolClient, 'query'> & {
  readonly totalCount?: never
}

export const orderStore: AggregateStore<OrderState, Client> = {
  async load(client, id) {
    const { rows } = await client.query(
      'select id, lines, status, version from orders where id = $1',
      [id]
    )
    if (rows.length === 0) {
      return undefined
    }
    const { version, ...state } = rows[0]
    return { state, version }
  },

  async insert(client, { id, lines, status }, version) {
    const { rowCount } = await client.query(
      `insert into orders (id, lines, status, version) values ($1, $2, $3, $4)
       on conflict do nothing`,
      [id, JSON.stringify(lines), status, version]
    )
    return rowCount === 1
  },

  async update(client, { id, lines, status }, { from, to }) {
    const { rowCount } = await client.query(
      `update orders set lines = $2, status = $3, version = $4
       where id = $1 and version = $5`,
      [id, JSON.stringify(lines), status, to, from]
    )
    return rowCount === 1
  }
}
