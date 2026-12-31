import { defineCommand } from '@node-ts/bus-messages'

/**
 * The timeout that the shipping workflow sends itself. No other service sends or handles it, so it isn't in the messages
 * package.
 */
export const PaymentOverdue = defineCommand('shipping/payment-overdue')()
