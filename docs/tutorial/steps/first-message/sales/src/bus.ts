import { Bus, BusConfiguration } from '@node-ts/bus-core'
import { placeOrderHandler } from './place-order-handler.js'

/**
 * Configures the bus, for index.ts to run
 */
export const busConfiguration = (): BusConfiguration =>
  Bus.configure().withHandler(placeOrderHandler)
