import { AggregateStore } from '@node-ts/ddd'
import { PoolClient } from 'pg'
import { OrderState } from './order.js'

/**
 * All that the store needs of a transaction, so that it takes that of the bus too. A pool has a `totalCount`, so it's
 * refused: each of its queries can run on another connection, outside your transaction.
 */
export type Client = Pick<PoolClient, 'query'> & {
  readonly totalCount?: never
}

export const orderStore: AggregateStore<OrderState, Client> = {
  async load(client, id) {
    const { rows } = await client.query(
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

  async insert(client, { id, lines, status, note }, version) {
    const { rowCount } = await client.query(
      `insert into orders (id, lines, status, note, version)
       values ($1, $2, $3, $4, $5)
       on conflict do nothing`,
      [id, JSON.stringify(lines), status, note, version]
    )
    return rowCount === 1
  },

  async update(client, { id, lines, status, note }, { from, to }) {
    const { rowCount } = await client.query(
      `update orders set lines = $2, status = $3, note = $4, version = $5
       where id = $1 and version = $6`,
      [id, JSON.stringify(lines), status, note, to, from]
    )
    return rowCount === 1
  }
}
