import { Event } from '@node-ts/bus-messages'

/**
 * An order is on its way to the customer
 */
export class OrderShipped extends Event {
  static readonly NAME = 'shipping/order-shipped'
  readonly $name = OrderShipped.NAME
  $version = 0

  constructor(readonly orderId: string) {
    super()
  }
}

/**
 * An order won't be shipped, since it wasn't paid for in time
 */
export class OrderCancelled extends Event {
  static readonly NAME = 'shipping/order-cancelled'
  readonly $name = OrderCancelled.NAME
  $version = 0

  constructor(readonly orderId: string) {
    super()
  }
}
