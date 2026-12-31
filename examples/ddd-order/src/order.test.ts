import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CancellationRefused,
  Order,
  OrderCancelled,
  OrderInvalid,
  OrderPaid,
  OrderPlaced,
  RefundDue
} from './order.js'

const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]

test('an order can be cancelled until it is paid', () => {
  const order = Order.place({ id: 'order-1', lines })
  order.cancel({ reason: 'Too expensive' })

  assert.equal(order.state.status, 'cancelled')
  assert.deepEqual(order.events, [
    new OrderPlaced({ total: 9_000 }),
    new OrderCancelled({ reason: 'Too expensive' })
  ])
})

test('a paid order goes ahead', () => {
  const order = Order.place({ id: 'order-1', lines })
  order.pay()
  order.cancel({ reason: 'Too expensive' })

  assert.equal(order.state.status, 'paid')
  assert.deepEqual(order.events, [
    new OrderPlaced({ total: 9_000 }),
    new OrderPaid(),
    new CancellationRefused()
  ])
})

test('money for a cancelled order goes back', () => {
  const order = Order.place({ id: 'order-1', lines })
  order.cancel({ reason: 'Too expensive' })
  order.pay()

  assert.deepEqual(order.events.at(-1), new RefundDue({ amount: 9_000 }))
})

test('an order has to make sense', () => {
  assert.throws(() => Order.place({ id: 'order-1', lines: [] }), OrderInvalid)
  assert.throws(
    () =>
      Order.place({ id: 'order-1', lines: [{ ...lines[0], quantity: -2 }] }),
    OrderInvalid
  )
})
