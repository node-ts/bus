import { Bus } from '@node-ts/bus-core'
import { inMemoryStore } from '@node-ts/ddd'
import { cancelOrderHandler } from './cancel-order-handler.js'
import { orderCancelledHandler, orderPlacedHandler } from './email-handlers.js'
import { orderRepository } from './order-repository.js'

export const orders = orderRepository(inMemoryStore())

export const bus = Bus.configure()
  // Handles each message in a transaction, which the repository needs
  .withOutbox()
  .withHandler(cancelOrderHandler(orders))
  .withHandler(orderPlacedHandler, orderCancelledHandler)
  .build()
