import { AggregateStore } from '@node-ts/ddd'
import { and, eq } from 'drizzle-orm'
import { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core'
import { OrderLine, OrderState } from '../../ddd/order.js'

export const orders = pgTable('orders', {
  id: text().primaryKey(),
  lines: jsonb().$type<readonly OrderLine[]>().notNull(),
  status: text().$type<OrderState['status']>().notNull(),
  note: text(),
  version: integer().notNull()
})

/**
 * The `tx` of a transaction, or a database on one client. `db` itself has a pool as its `$client`, so it's refused: it would
 * save the order outside your transaction.
 */
export type Transaction = NodePgDatabase & {
  readonly $client?: { readonly query: unknown; readonly totalCount?: never }
}

export const orderStore: AggregateStore<OrderState, Transaction> = {
  async load(tx, id) {
    const [row] = await tx.select().from(orders).where(eq(orders.id, id))
    if (!row) {
      return undefined
    }
    const { version, note, ...order } = row
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(tx, state, version) {
    const { rowCount } = await tx
      .insert(orders)
      .values({ ...state, version })
      .onConflictDoNothing()
    return rowCount === 1
  },

  async update(tx, { id, ...order }, { from, to }) {
    const { rowCount } = await tx
      .update(orders)
      // Drizzle leaves out what's undefined, so clear the note with null
      .set({ ...order, note: order.note ?? null, version: to })
      .where(and(eq(orders.id, id), eq(orders.version, from)))
    return rowCount === 1
  }
}
