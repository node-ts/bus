import { Command, Event } from '@node-ts/bus-messages'

/**
 * Asks Billing to charge the customer for an order
 */
export class RequestPayment extends Command {
  static readonly NAME = 'billing/request-payment'
  readonly $name = RequestPayment.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly amount: number
  ) {
    super()
  }
}

/**
 * The customer paid for an order
 */
export class PaymentReceived extends Event {
  static readonly NAME = 'billing/payment-received'
  readonly $name = PaymentReceived.NAME
  $version = 0

  constructor(readonly orderId: string) {
    super()
  }
}

/**
 * Asks Billing to give the customer their money back
 */
export class RefundPayment extends Command {
  static readonly NAME = 'billing/refund-payment'
  readonly $name = RefundPayment.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly amount: number
  ) {
    super()
  }
}
