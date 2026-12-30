import { bus } from './empty.js'
import { reserveRoom } from './handlers.js'

bus.withHandler(reserveRoom)
