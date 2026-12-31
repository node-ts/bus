import { Bus } from '@node-ts/bus-core'
import { cancelOrderHandler, paymentReceivedHandler } from './order-handlers.js'
import { orderRepository } from './order-repository.js'
import { orderStore } from './order-store.js'
import {
  cancellationRefusedHandler,
  orderCancelledHandler,
  orderPlacedHandler,
  refundDueHandler
} from './other-services.js'
import { createPersistence, createTransport } from './postgres.js'

export const orders = orderRepository(orderStore)

export const bus = Bus.configure()
  .withTransport(createTransport())
  .withPersistence(createPersistence())
  // Creates the bus' own tables as it starts. In production, `bus provision` does that when you deploy.
  .withAutoProvision()
  // Handles each message in a transaction, which the repository needs
  .withOutbox()
  // Handles several messages at once, as several instances of the service would
  .withConcurrency(4)
  .withHandler(cancelOrderHandler(orders), paymentReceivedHandler(orders))
  .withHandler(
    orderPlacedHandler,
    orderCancelledHandler,
    cancellationRefusedHandler,
    refundDueHandler
  )
  .build()
