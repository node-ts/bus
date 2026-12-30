import { Bus, BusConfiguration, defaultRecoverability } from '@node-ts/bus-core'
import { PaymentReceived } from '@shop/messages'
import { createPersistence } from './persistence.js'
import { refundPaymentHandler } from './refund-payment-handler.js'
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
    // Gives up after 4 attempts, 2 seconds apart, so that you can watch it. The default is 10, over 41 minutes.
    .withRecoverability(defaultRecoverability({ maxAttempts: 4, delay: 2_000 }))
    .withHandler(requestPaymentHandler)
    .withHandler(refundPaymentHandler)
    .withSentMessages(PaymentReceived)
    // Doesn't start if provisioning hasn't prepared the transport for one of them
    .withResourceVerification({ sentMessages: true })
