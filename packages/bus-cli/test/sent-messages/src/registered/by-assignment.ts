import { Bus } from '@node-ts/bus-core'
import { reserveRoom } from './handlers.js'

let bus = Bus.configure()
bus = bus.withHandler(reserveRoom)

export { bus }
