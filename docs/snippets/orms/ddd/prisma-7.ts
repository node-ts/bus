import { AggregateStore } from '@node-ts/ddd'
import { OrderLine, OrderState } from '../../ddd/order.js'
import { transactionPrisma } from '../prisma-7.js'

/** Prisma's type for a JSON column is an object with any fields */
const toJson = (lines: readonly OrderLine[]) => lines.map(line => ({ ...line }))

export const orderStore: AggregateStore<OrderState> = {
  async load(ctx, id) {
    const row = await transactionPrisma(ctx).order.findUnique({ where: { id } })
    if (!row) {
      return undefined
    }
    const { version, note, ...columns } = row
    // Prisma only knows that they're JSON and text
    const order = columns as unknown as Omit<OrderState, 'note'>
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(ctx, { lines, ...order }, version) {
    const { count } = await transactionPrisma(ctx).order.createMany({
      data: [{ ...order, lines: toJson(lines), version }],
      skipDuplicates: true
    })
    return count === 1
  },

  async update(ctx, { id, lines, status, note }, { from, to }) {
    const { count } = await transactionPrisma(ctx).order.updateMany({
      where: { id, version: from },
      // Prisma leaves out what's undefined, so clear the note with null
      data: { lines: toJson(lines), status, note: note ?? null, version: to }
    })
    return count === 1
  }
}
