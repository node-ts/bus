import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { postgresTestTransaction } from '@node-ts/bus-postgres'
import { deepStrictEqual } from 'node:assert'
import { ItemShipped, ShipItem } from './messages/index.js'
import { shipItemHandler } from './outbox.js'

// In a test, with any test runner
const queries: unknown[][] = []
const ctx = handlerContext({
  // postgresTransaction(ctx) in the handler returns this client
  transaction: postgresTestTransaction({
    query: async (...args: unknown[]) => {
      queries.push(args)
      return { rows: [], rowCount: 1 }
    }
  })
})

await shipItemHandler.messageHandler(
  ShipItem({ itemId: 'item-1', customerId: 'customer-1' }),
  messageAttributes(),
  ctx
)

deepStrictEqual(queries, [
  [
    'insert into shipments (item_id, customer_id) values ($1, $2)',
    ['item-1', 'customer-1']
  ]
])
deepStrictEqual(
  ctx.publishedOf(ItemShipped).map(({ message }) => message.itemId),
  ['item-1']
)
