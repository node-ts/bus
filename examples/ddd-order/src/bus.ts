import { Bus } from '@node-ts/bus-core'
import { cancelOrderHandler } from './cancel-order-handler.js'
import { orderCancelledHandler, orderPlacedHandler } from './email-handlers.js'
import { orderRepository } from './order-repository.js'
import { orderStore } from './order-store.js'
import { createPersistence, createTransport } from './postgres.js'

export const orders = orderRepository(orderStore)

export const bus = Bus.configure()
  .withTransport(createTransport())
  .withPersistence(createPersistence())
  // Creates the bus' own tables as it starts. In production, `bus provision` does that when you deploy.
  .withAutoProvision()
  // Handles each message in a transaction, which the repository needs
  .withOutbox()
  .withHandler(cancelOrderHandler(orders))
  .withHandler(orderPlacedHandler, orderCancelledHandler)
  .build()
