import { storeChecks } from '@node-ts/ddd'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { orderStore, type Client } from './order-store.js'
import type { OrderState } from './order.js'
import { inTransaction, pool } from './postgres.js'

after(() => pool.end())

const checks = storeChecks<OrderState, Client>({
  store: orderStore,
  transaction: inTransaction,
  create: () => ({
    id: randomUUID(),
    lines: [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }],
    status: 'awaiting-payment'
  }),
  // Changes every field but the id
  change: ({ id }) => ({
    id,
    lines: [{ sku: 'toaster', quantity: 1, unitPrice: 3_000 }],
    status: 'paid'
  })
})
for (const { name, run } of checks) {
  test(name, run)
}
