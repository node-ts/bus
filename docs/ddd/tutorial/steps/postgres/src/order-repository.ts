import { defineRepository } from '@node-ts/ddd'
import { orderStore } from './order-store.js'
import { Order } from './order.js'

export const orders = defineRepository({
  name: 'Order',
  aggregate: Order,
  store: orderStore
})
