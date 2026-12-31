import { Bus } from '@node-ts/bus-core'
import { inMemoryStore } from '@node-ts/ddd'
import { cancelOrderHandler, paymentReceivedHandler } from './order-handlers.js'
import { orderRepository } from './order-repository.js'
import {
  cancellationRefusedHandler,
  orderCancelledHandler,
  orderPlacedHandler,
  refundDueHandler
} from './other-services.js'

export const orders = orderRepository(inMemoryStore())

export const bus = Bus.configure()
  // Handles each message in a transaction, which the repository needs
  .withOutbox()
  .withHandler(cancelOrderHandler(orders), paymentReceivedHandler(orders))
  .withHandler(
    orderPlacedHandler,
    orderCancelledHandler,
    cancellationRefusedHandler,
    refundDueHandler
  )
  .build()
