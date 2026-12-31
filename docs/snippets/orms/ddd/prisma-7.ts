import { AggregateStore } from '@node-ts/ddd'
import { OrderLine, OrderState } from '../../ddd/order.js'
import { Prisma } from '../prisma-7/generated/client.js'

/** Prisma's type for a JSON column is an object with any fields */
const toJson = (lines: readonly OrderLine[]) => lines.map(line => ({ ...line }))

/** Refuses the client itself, which can connect: it would save the order outside your transaction */
export type Transaction = Prisma.TransactionClient & {
  readonly $connect?: never
}

export const orderStore: AggregateStore<OrderState, Transaction> = {
  async load(tx, id) {
    const row = await tx.order.findUnique({ where: { id } })
    if (!row) {
      return undefined
    }
    const { version, note, ...columns } = row
    // Prisma only knows that they're JSON and text
    const order = columns as unknown as Omit<OrderState, 'note'>
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(tx, { lines, ...order }, version) {
    const { count } = await tx.order.createMany({
      data: [{ ...order, lines: toJson(lines), version }],
      skipDuplicates: true
    })
    return count === 1
  },

  async update(tx, { id, lines, status, note }, { from, to }) {
    const { count } = await tx.order.updateMany({
      where: { id, version: from },
      // Prisma leaves out what's undefined, so clear the note with null
      data: { lines: toJson(lines), status, note: note ?? null, version: to }
    })
    return count === 1
  }
}
