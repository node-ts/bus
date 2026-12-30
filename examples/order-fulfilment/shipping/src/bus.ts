import { Bus, BusConfiguration } from '@node-ts/bus-core'
import {
  OrderCancelled,
  OrderShipped,
  RefundPayment,
  RequestPayment
} from '@shop/messages'
import { PaymentOverdue } from './payment-overdue.js'
import { createPersistence } from './persistence.js'
import { shippingWorkflow } from './shipping-workflow.js'
import { createTransport } from './transport.js'

/**
 * Configures the bus, for index.ts to run and `npm run provision` to create its queues and tables
 */
export const busConfiguration = (): BusConfiguration =>
  Bus.configure()
    .withTransport(createTransport())
    .withPersistence(createPersistence())
    // Saves the workflow and what it sends in one transaction, and handles a message that arrives twice only once
    .withOutbox()
    .withWorkflow(shippingWorkflow)
    .withSentMessages(
      RequestPayment,
      RefundPayment,
      OrderShipped,
      OrderCancelled,
      PaymentOverdue
    )
    // Doesn't start if provisioning hasn't prepared the transport for one of them
    .withResourceVerification({ sentMessages: true })
