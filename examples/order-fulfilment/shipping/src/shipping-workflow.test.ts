import { testWorkflow } from '@node-ts/bus-core'
import { OrderPlaced, PaymentReceived, RefundPayment } from '@shop/messages'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PAYMENT_DUE_MS, shippingWorkflow } from './shipping-workflow.js'

test('ships an order once it is paid', async () => {
  const order = testWorkflow(shippingWorkflow)
  await order.when(
    OrderPlaced({ orderId: 'order-1', item: 'a kettle', amount: 4_500 })
  )

  const paid = await order.when(PaymentReceived({ orderId: 'order-1' }))
  assert.equal(paid.state?.status, 'shipped')
})

test('refunds a payment that arrives after the order is cancelled', async () => {
  const order = testWorkflow(shippingWorkflow)
  await order.when(
    OrderPlaced({ orderId: 'order-1', item: 'a kettle', amount: 4_500 })
  )

  // Moves the clock on, so the test doesn't wait
  const [overdue] = await order.advanceTime(PAYMENT_DUE_MS)
  assert.equal(overdue?.state?.status, 'cancelled')

  const paid = await order.when(PaymentReceived({ orderId: 'order-1' }))
  assert.equal(paid.state?.status, 'refunded')
  assert.deepEqual(
    paid.sent.map(({ message }) => message),
    [RefundPayment({ orderId: 'order-1', amount: 4_500 })]
  )
})
