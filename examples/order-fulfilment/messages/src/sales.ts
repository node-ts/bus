import { Command, Event } from '@node-ts/bus-messages'

/**
 * Asks Sales to take an order
 */
export class PlaceOrder extends Command {
  static readonly NAME = 'sales/place-order'
  readonly $name = PlaceOrder.NAME
  $version = 0

  /**
   * @param amount what it costs, in cents
   */
  constructor(
    readonly orderId: string,
    readonly item: string,
    readonly amount: number
  ) {
    super()
  }
}

/**
 * Sales took an order
 */
export class OrderPlaced extends Event {
  static readonly NAME = 'sales/order-placed'
  readonly $name = OrderPlaced.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly item: string,
    readonly amount: number
  ) {
    super()
  }
}
