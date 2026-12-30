import { Bus, handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomFull, RoomReserved } from '../messages.js'
import * as packages from './audit.js'

const { audit } = packages
const alias = packages.audit

export const bus = Bus.configure().withHandler(
  handlerFor(ReserveRoom, async ({ room }, _attributes, ctx) => {
    await packages.audit.publish(RoomReserved({ room }))
    await alias.publish(RoomReserved({ room }))
    await audit.publish(RoomReserved({ room }))
    await ctx.publish(new RoomFull())
  })
)
