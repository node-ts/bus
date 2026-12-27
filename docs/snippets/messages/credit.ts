// The messages of the request/reply guide
import { Command, Event } from '@node-ts/bus-messages'

/**
 * A customer submitted an order, which needs a credit check before it's
 * accepted
 */
export class OrderSubmitted extends Event {
  static readonly NAME = 'my-app/orders/order-submitted'
  readonly $name = OrderSubmitted.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly customerId: string,
    readonly amount: number
  ) {
    super()
  }
}

/**
 * The request: check that a customer has the credit for an amount
 */
export class CheckCredit extends Command {
  static readonly NAME = 'my-app/credit/check-credit'
  readonly $name = CheckCredit.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly customerId: string,
    readonly amount: number
  ) {
    super()
  }
}

/**
 * The timeout: the credit check took too long to answer
 */
export class CreditCheckTimedOut extends Command {
  static readonly NAME = 'my-app/orders/credit-check-timed-out'
  readonly $name = CreditCheckTimedOut.NAME
  $version = 0
}

/**
 * The reply: the result of a credit check
 */
export class CreditChecked extends Event {
  static readonly NAME = 'my-app/credit/credit-checked'
  readonly $name = CreditChecked.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly approved: boolean
  ) {
    super()
  }
}
