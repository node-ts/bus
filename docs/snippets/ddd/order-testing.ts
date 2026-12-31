import { handlerContext, testWorkflow, WorkflowStatus } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { defineRepository, inMemoryStore, storeChecks } from '@node-ts/ddd'
import { deepStrictEqual, strictEqual, throws } from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { Pool } from 'pg'
import { inTransaction } from './in-transaction.js'
import * as messages from './messages.js'
import { cancelOrderHandler } from './order-handlers.js'
import { orderRepository } from './order-publishing.js'
import { Client, orderStore } from './order-store.js'
import { orderWorkflow, TIME_TO_PAY_MS } from './order-workflow.js'
import {
  CancellationRefused,
  Order,
  OrderInvalid,
  OrderPaid,
  OrderPlaced,
  OrderState
} from './order.js'

// Functions, so that docs/test/ddd.integration.ts can run them. ddd-stores.integration.ts runs the checks of each store.

export const testAggregate = (): void => {
  // #region aggregate
  const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]

  const order = Order.place({ id: 'order-1', lines })
  order.pay()
  order.cancel({ reason: 'Too expensive' })

  strictEqual(order.state.status, 'paid')
  deepStrictEqual(order.events, [
    new OrderPlaced({ total: 9_000 }),
    new OrderPaid(),
    new CancellationRefused()
  ])
  throws(() => Order.place({ id: 'order-2', lines: [] }), OrderInvalid)
  // #endregion aggregate
}

export const testSaving = async (): Promise<void> => {
  const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
  // #region saving
  const orders = defineRepository({
    name: 'Order',
    aggregate: Order,
    store: inMemoryStore<OrderState>()
  })
  // Any object will do for the transaction, since this store has none
  await orders.add({}, Order.place({ id: 'order-1', lines }))

  const { state } = await orders.change({}, 'order-1', order => order.pay())

  strictEqual(state.status, 'paid')
  // #endregion saving
}

export const testHandler = async (): Promise<void> => {
  const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]
  // #region handler
  const store = inMemoryStore(Order.place({ id: 'order-1', lines }).state)
  const handler = cancelOrderHandler(orderRepository(store))
  // Records what the handler publishes. Any object will do for the transaction.
  const ctx = handlerContext({ transaction: {} })

  await handler.messageHandler(
    messages.CancelOrder({ orderId: 'order-1', reason: 'Too expensive' }),
    messageAttributes(),
    ctx
  )

  deepStrictEqual(
    ctx.published.map(({ message }) => message),
    [messages.OrderCancelled({ orderId: 'order-1' })]
  )
  // #endregion handler
}

export const testStore = (pool: Pool): void => {
  // #region store
  const checks = storeChecks<OrderState, Client>({
    store: orderStore,
    transaction: work => inTransaction(pool, work),
    create: () => ({
      id: randomUUID(),
      lines: [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }],
      status: 'awaiting-payment',
      note: 'Ring twice'
    }),
    // Changes every field but the id, and leaves out the optional note
    change: ({ id }) => ({
      id,
      lines: [{ sku: 'toaster', quantity: 1, unitPrice: 3_000 }],
      status: 'paid'
    })
  })
  for (const { name, run } of checks) {
    void it(name, run)
  }
  // #endregion store
}

export const testProcess = async (): Promise<void> => {
  // #region workflow
  const scenario = testWorkflow(orderWorkflow)
  await scenario.when(
    messages.OrderPlaced({ orderId: 'order-1', total: 9_000 })
  )

  // Nobody pays for a day
  const [timedOut] = await scenario.advanceTime(TIME_TO_PAY_MS)
  deepStrictEqual(
    timedOut.sent.map(({ message }) => message),
    [messages.CancelOrder({ orderId: 'order-1', reason: 'Not paid' })]
  )

  const cancelled = await scenario.when(
    messages.OrderCancelled({ orderId: 'order-1' })
  )
  strictEqual(cancelled.status, WorkflowStatus.Complete)
  // #endregion workflow
}
