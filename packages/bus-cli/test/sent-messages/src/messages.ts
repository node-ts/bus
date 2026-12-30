import {
  Command,
  defineCommand,
  defineEvent,
  Event,
  StandardSchema
} from '@node-ts/bus-messages'

/** Handled by every bus here */
export const ReserveRoom = defineCommand('fixture/reserve-room')<{
  room: string
}>()

export const RoomReserved = defineEvent('fixture/room-reserved')<{
  room: string
}>()

export class RoomFull extends Event {
  static readonly NAME = 'fixture/room-full'
  readonly $name = RoomFull.NAME
  $version = 0
}

/** Its `$name` is typed as a string */
export class ChargeCard extends Command {
  static NAME = 'fixture/charge-card'
  $name = ChargeCard.NAME
  $version = 0
}

const schema: StandardSchema<{ at: string }, { at: Date }> = {
  '~standard': {
    version: 1,
    vendor: 'fixture',
    validate: value => ({ value: value as { at: Date } })
  }
}
export const SendReceipt = defineCommand('fixture/send-receipt')(schema)

export const RemindGuest = defineCommand('fixture/remind-guest')()
export const RoomChecked = defineEvent('fixture/room-checked')()
export const GuestArrived = defineEvent('fixture/guest-arrived')()
export const NeverSent = defineEvent('fixture/never-sent')()

export interface AuditRoom extends Command {
  $name: 'fixture/audit-room'
}

export type RoomEvent = RoomFull | ReturnType<typeof RoomReserved>
