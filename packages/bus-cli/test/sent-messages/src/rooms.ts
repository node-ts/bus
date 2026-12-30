import type { BusSender, HandlerContext } from '@node-ts/bus-core'
import type { Message } from '@node-ts/bus-messages'
import {
  AuditRoom,
  GuestArrived,
  NeverSent,
  RemindGuest,
  RoomChecked,
  RoomEvent,
  RoomFull,
  RoomReserved
} from './messages.js'

export const announce = async (sender: BusSender): Promise<void> =>
  sender.publish(GuestArrived())

export class Rooms {
  async check(ctx: HandlerContext): Promise<void> {
    await ctx.publish(RoomChecked())
  }

  /** Nothing calls it */
  async unused(ctx: HandlerContext): Promise<void> {
    await ctx.publish(NeverSent())
  }
}

/** Nothing uses it */
export const unused = async (ctx: HandlerContext): Promise<void> =>
  ctx.publish(NeverSent())

export const audit = async (ctx: HandlerContext): Promise<void> => {
  const command: AuditRoom = { $name: 'fixture/audit-room', $version: 0 }
  await ctx.send(command)
}

/** They could be sent any of several messages, or anything at all */
export const publishEither = async (
  ctx: HandlerContext,
  event: RoomEvent
): Promise<void> => ctx.publish(event)

export const publishAll = async (
  ctx: HandlerContext,
  messages: Message[]
): Promise<void> => {
  await Promise.all(messages.map(async message => ctx.publish(message)))
}

export const publishGeneric = async <TEvent extends RoomFull>(
  ctx: HandlerContext,
  event: TEvent
): Promise<void> => ctx.publish(event)

export const publishAny = async (
  ctx: HandlerContext,
  event: any
): Promise<void> => ctx.publish(event)

/** Looks like a bus, but isn't one */
export const outbox = {
  publish: async (_event: unknown): Promise<void> => undefined
}

export const remind = async (ctx: HandlerContext): Promise<void> =>
  ctx.send(RemindGuest(), { deliverAfter: 60_000 })

export const reserved = RoomReserved({ room: '1' })
