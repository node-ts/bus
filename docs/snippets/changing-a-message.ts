import { Bus, BusConfiguration, handlerFor } from '@node-ts/bus-core'
import { defineEvent } from '@node-ts/bus-messages'

declare const printLabel: (orderId: string, address: Address) => Promise<void>

/** A stand-in for however your application reads an address from text */
declare const parseAddress: (text: string) => Address

// #region optional-field
export const OrderDelivered = defineEvent('my-app/shipping/order-delivered')<{
  orderId: string
  // New. A message from before it was added doesn't have it.
  signedBy?: string
}>()
// #endregion optional-field

// #region messages
export const OrderPlaced = defineEvent('my-app/sales/order-placed')<{
  orderId: string
  address: string
}>()

export interface Address {
  street: string
  city: string
}

/** Replaces `OrderPlaced`, whose address was one line of text */
export const OrderPlacedV2 = defineEvent('my-app/sales/order-placed-v2')<{
  orderId: string
  address: Address
}>()
// #endregion messages

// #region handle-both
const orderPlacedHandler = handlerFor(
  OrderPlaced,
  async ({ orderId, address }) => printLabel(orderId, parseAddress(address))
)
const orderPlacedV2Handler = handlerFor(
  OrderPlacedV2,
  async ({ orderId, address }) => printLabel(orderId, address)
)

export const configureShipping = (): BusConfiguration =>
  Bus.configure()
    .withHandler(orderPlacedHandler)
    .withHandler(orderPlacedV2Handler)
// #endregion handle-both
