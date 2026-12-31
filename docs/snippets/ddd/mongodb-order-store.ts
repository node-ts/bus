import { AggregateStore } from '@node-ts/ddd'
import { ClientSession, Collection, MongoServerError } from 'mongodb'
import { OrderState } from './order.js'

// #region store
const WRITE_CONFLICT = 112

interface OrderDocument extends Omit<OrderState, 'id'> {
  _id: string
  version: number
}

export const mongodbOrderStore = (
  // Of the client that starts the sessions
  orders: Collection<OrderDocument>
): AggregateStore<OrderState, ClientSession> => ({
  async load(session, id) {
    const document = await orders.findOne({ _id: id }, { session })
    if (!document) {
      return undefined
    }
    const { _id, version, ...order } = document
    return { state: { id: _id, ...order }, version }
  },

  async insert(session, { id, ...order }, version) {
    // Not insertOne(), since a duplicate key error ends the transaction
    const { upsertedCount } = await orders.updateOne(
      { _id: id },
      { $setOnInsert: { ...order, version } },
      { session, upsert: true }
    )
    return upsertedCount === 1
  },

  async update(session, { id, ...order }, { from, to }) {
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
