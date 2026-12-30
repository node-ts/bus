import { Bus } from '@node-ts/bus-core'
import * as handlers from './handlers.js'

export const bus = Bus.configure()
for (const handler of Object.values(handlers)) {
  bus.withHandler(handler)
}
