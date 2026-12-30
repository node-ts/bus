import { Bus } from '@node-ts/bus-core'
import { reserveRoom } from './handlers.js'

export const bus = Bus.configure()
export const withHandlers = bus.asSendOnly().withHandler(reserveRoom)
