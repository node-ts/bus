import { mongoSession } from '@node-ts/bus-mongodb'
import { AggregateStore } from '@node-ts/ddd'
import { Collection, MongoServerError } from 'mongodb'
import { OrderState } from './order.js'

// #region store
const WRITE_CONFLICT = 112

interface OrderDocument extends Omit<OrderState, 'id'> {
  _id: string
  version: number
}

export const mongodbOrderStore = (
  // Of the client that the MongodbPersistence was given
  orders: Collection<OrderDocument>
): AggregateStore<OrderState> => ({
  async load(ctx, id) {
    const session = mongoSession(ctx)
    const document = await orders.findOne({ _id: id }, { session })
    if (!document) {
      return undefined
    }
    const { _id, version, ...order } = document
    return { state: { id: _id, ...order }, version }
  },

  async insert(ctx, { id, ...order }, version) {
    const session = mongoSession(ctx)
    // Not insertOne(), since a duplicate key error ends the transaction
    const { upsertedCount } = await orders.updateOne(
      { _id: id },
      { $setOnInsert: { ...order, version } },
      { session, upsert: true }
    )
    return upsertedCount === 1
  },

  async update(ctx, { id, ...order }, { from, to }) {
    const session = mongoSession(ctx)
    try {
      const { matchedCount } = await orders.replaceOne(
        { _id: id, version: from },
        { ...order, version: to },
        { session }
      )
      return matchedCount === 1
    } catch (error) {
      // MongoDB may see that someone else changed it before it compares the version
      if (error instanceof MongoServerError && error.code === WRITE_CONFLICT) {
        return false
      }
      throw error
    }
  }
})
// #endregion store
