import { Bus, BusConfiguration, handlerFor } from '@node-ts/bus-core'
import { Event } from '@node-ts/bus-messages'

declare const printLabel: (orderId: string, address: Address) => Promise<void>

/** A stand-in for however your application reads an address from text */
declare const parseAddress: (text: string) => Address

// #region optional-field
export class OrderDelivered extends Event {
  static readonly NAME = 'my-app/shipping/order-delivered'
  readonly $name = OrderDelivered.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    // New. A message from before it was added doesn't have it.
    readonly signedBy?: string
  ) {
    super()
  }
}
// #endregion optional-field

// #region messages
export class OrderPlaced extends Event {
  static readonly NAME = 'my-app/sales/order-placed'
  readonly $name = OrderPlaced.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly address: string
  ) {
    super()
  }
}

export interface Address {
  street: string
  city: string
}

/** Replaces `OrderPlaced`, whose address was one line of text */
export class OrderPlacedV2 extends Event {
  static readonly NAME = 'my-app/sales/order-placed-v2'
  readonly $name = OrderPlacedV2.NAME
  $version = 0

  constructor(
    readonly orderId: string,
    readonly address: Address
  ) {
    super()
  }
}
// #endregion messages

// #region handle-both
const orderPlacedHandler = handlerFor(OrderPlaced, async order =>
  printLabel(order.orderId, parseAddress(order.address))
)
const orderPlacedV2Handler = handlerFor(OrderPlacedV2, async order =>
  printLabel(order.orderId, order.address)
)

export const configureShipping = (): BusConfiguration =>
  Bus.configure()
    .withHandler(orderPlacedHandler)
    .withHandler(orderPlacedV2Handler)
// #endregion handle-both
