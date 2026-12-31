import { AggregateStore } from '@node-ts/ddd'
import { and, eq } from 'drizzle-orm'
import { integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core'
import { OrderLine, OrderState } from '../../ddd/order.js'
import { transactionDb } from '../drizzle.js'

export const orders = pgTable('orders', {
  id: text().primaryKey(),
  lines: jsonb().$type<readonly OrderLine[]>().notNull(),
  status: text().$type<OrderState['status']>().notNull(),
  note: text(),
  version: integer().notNull()
})

export const orderStore: AggregateStore<OrderState> = {
  async load(ctx, id) {
    const [row] = await transactionDb(ctx)
      .select()
      .from(orders)
      .where(eq(orders.id, id))
    if (!row) {
      return undefined
    }
    const { version, note, ...order } = row
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(ctx, state, version) {
    const { rowCount } = await transactionDb(ctx)
      .insert(orders)
      .values({ ...state, version })
      .onConflictDoNothing()
    return rowCount === 1
  },

  async update(ctx, { id, ...order }, { from, to }) {
    const { rowCount } = await transactionDb(ctx)
      .update(orders)
      // Drizzle leaves out what's undefined, so clear the note with null
      .set({ ...order, note: order.note ?? null, version: to })
      .where(and(eq(orders.id, id), eq(orders.version, from)))
    return rowCount === 1
  }
}
