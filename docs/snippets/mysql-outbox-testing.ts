import { handlerContext } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { mysqlTestTransaction } from '@node-ts/bus-mysql'
import { deepStrictEqual } from 'node:assert'
import { ItemShipped, ShipItem } from './messages/index.js'
import { shipItemHandler } from './mysql-outbox.js'

// In a test, with any test runner
const statements: unknown[][] = []
const ctx = handlerContext({
  // mysqlTransaction(ctx) in the handler runs its statements on this client
  transaction: mysqlTestTransaction({
    execute: async (...args: unknown[]) => {
      statements.push(args)
      return [[], []]
    }
  })
})

await shipItemHandler.messageHandler(
  ShipItem({ itemId: 'item-1', customerId: 'customer-1' }),
  messageAttributes(),
  ctx
)

deepStrictEqual(statements, [
  [
    'insert into shipments (item_id, customer_id) values (?, ?)',
    ['item-1', 'customer-1']
  ]
])
deepStrictEqual(
  ctx.publishedOf(ItemShipped).map(({ message }) => message.itemId),
  ['item-1']
)
