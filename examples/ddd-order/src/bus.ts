import { Bus } from '@node-ts/bus-core'
import {
  PostgresPersistence,
  PostgresTransport,
  postgresTransaction
} from '@node-ts/bus-postgres'
import { contextStore } from '@node-ts/ddd'
import { cancelOrderHandler, paymentReceivedHandler } from './order-handlers.js'
import { orderRepository } from './order-repository.js'
import { orderStore } from './order-store.js'
import {
  cancellationRefusedHandler,
  orderCancelledHandler,
  orderPlacedHandler,
  refundDueHandler
} from './other-services.js'
import { connection } from './postgres.js'

const schemaName = 'bus'

// The same queries, in the transaction that the bus opens
export const orders = orderRepository(
  contextStore(orderStore, postgresTransaction)
)

export const bus = Bus.configure()
  // Queues the messages in Postgres too, so there's no broker to run
  .withTransport(
    new PostgresTransport({ connection, schemaName, queueName: 'orders' })
  )
  .withPersistence(new PostgresPersistence({ connection, schemaName }))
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
