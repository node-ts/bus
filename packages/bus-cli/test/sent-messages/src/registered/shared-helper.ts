import { Bus, BusConfiguration, handlerFor } from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from '../messages.js'

const configure = (): BusConfiguration => Bus.configure().withOutbox()

/** Lists what the handler of the other bus sends with it */
const audit = configure().withSentMessages(RoomReserved).asSendOnly().build()

export const bus = configure().withHandler(
  handlerFor(ReserveRoom, async ({ room }) =>
    audit.publish(RoomReserved({ room }))
  )
)
