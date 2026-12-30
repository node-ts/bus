import { handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from '../messages.js'

export const reserveRoom = handlerFor(
  ReserveRoom,
  async ({ room }, _attributes, ctx) => ctx.publish(RoomReserved({ room }))
)
