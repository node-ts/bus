import { Command } from '@node-ts/bus-messages'

/**
 * The timeout that the shipping workflow sends itself. No other service sends or handles it, so it isn't in the messages
 * package.
 */
export class PaymentOverdue extends Command {
  static readonly NAME = 'shipping/payment-overdue'
  readonly $name = PaymentOverdue.NAME
  $version = 0
}
