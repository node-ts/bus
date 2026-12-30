import { Bus, BusConfiguration } from '@node-ts/bus-core'
import { OrderPlaced, PlaceOrder, RequestPayment } from '@shop/messages'
import { paymentReceivedHandler } from './order-updates.js'
import { createPersistence } from './persistence.js'
import { placeOrderHandler } from './place-order-handler.js'
import { createTransport } from './transport.js'

/**
 * Configures the bus, for index.ts to run and `npm run provision` to create its queues and tables
 */
export const busConfiguration = (): BusConfiguration =>
  Bus.configure()
    .withTransport(createTransport())
    .withPersistence(createPersistence())
    // Sends what a handler sends only if it succeeds, and handles a message that arrives twice only once
    .withOutbox()
    .withHandler(placeOrderHandler)
    .withHandler(paymentReceivedHandler)
    // What this service sends, so that provisioning prepares the transport for it
    .withSentMessages(PlaceOrder, OrderPlaced, RequestPayment)
    // Doesn't start if provisioning hasn't prepared the transport for one of them
    .withResourceVerification({ sentMessages: true })
