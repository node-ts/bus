import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Order,
  OrderAlreadyPaid,
  OrderCancelled,
  OrderHasNoLines,
  OrderPlaced
} from './order.js'

const lines = [{ sku: 'kettle', quantity: 2, unitPrice: 4_500 }]

test('an order can be cancelled until it is paid', () => {
  const order = Order.place('order-1', lines)
  order.cancel('Too expensive')

  assert.equal(order.state.status, 'cancelled')
  assert.deepEqual(order.events, [
    new OrderPlaced(9_000),
    new OrderCancelled('Too expensive')
  ])
})

test('a paid order stays paid', () => {
  const order = Order.place('order-1', lines)
  order.pay()

  assert.throws(() => order.cancel('Too expensive'), OrderAlreadyPaid)
  assert.equal(order.state.status, 'paid')
})

test('an order needs a line', () => {
  assert.throws(() => Order.place('order-1', []), OrderHasNoLines)
})
