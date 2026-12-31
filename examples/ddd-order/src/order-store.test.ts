import { Bus } from '@node-ts/bus-core'
import { storeChecks } from '@node-ts/ddd'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { orderStore } from './order-store.js'
import type { OrderState } from './order.js'
import { createPersistence } from './postgres.js'

const bus = Bus.configure()
  .withPersistence(createPersistence())
  .withAutoProvision()
  .withOutbox()
  .asSendOnly()
  .build()

before(() => bus.initialize())
after(() => bus.dispose())

const checks = storeChecks<OrderState>({
  store: orderStore,
  transaction: work => bus.transaction(work),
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
