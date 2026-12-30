import { Bus, BusConfiguration } from '@node-ts/bus-core'
import { PaymentReceived } from '@shop/messages'
import { createPersistence } from './persistence.js'
import { requestPaymentHandler } from './request-payment-handler.js'
import { createTransport } from './transport.js'

/**
 * Configures the bus, for index.ts to run and `npm run provision` to create its queues and tables
 */
export const busConfiguration = (): BusConfiguration =>
  Bus.configure()
    .withTransport(createTransport())
    .withPersistence(createPersistence())
    .withOutbox()
    .withHandler(requestPaymentHandler)
    .withSentMessages(PaymentReceived)
    // Doesn't start if provisioning hasn't prepared the transport for one of them
    .withResourceVerification({ sentMessages: true })
