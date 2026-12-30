import {
  Bus,
  BusConfiguration,
  BusInstance,
  defineWorkflow,
  Handler,
  HandlerContext,
  handlerFor,
  Workflow,
  WorkflowMapper,
  WorkflowState
} from '@node-ts/bus-core'
import {
  ChargeCard,
  NeverSent,
  ReserveRoom,
  RoomChecked,
  RoomFull,
  RoomReserved,
  SendReceipt
} from './messages.js'
import * as rooms from './rooms.js'

const configure = (): BusConfiguration => Bus.configure()

export default configure().withHandler(
  handlerFor(ReserveRoom, async ({ room }, _attributes, ctx) => {
    await ctx.publish(RoomReserved({ room }))
    if (room === 'the first') {
      await ctx.publish(RoomReserved({ room }))
    }
  })
)

/** Every kind of message, sent in every way */
export const everything = (): BusConfiguration =>
  configure().withHandler(
    handlerFor(ReserveRoom, async (_command, _attributes, ctx) => {
      const { send } = ctx
      await send(new ChargeCard())
      await send(SendReceipt({ at: '2026-01-01' }))
      await rooms.remind(ctx)
      await rooms.audit(ctx)
      await rooms.announce(ctx)
      await new rooms.Rooms().check(ctx)
      await ctx.publish(
        ctx.correlationId ? RoomReserved({ room: '1' }) : new RoomFull()
      )
    })
  )

/** Only what certainly is sent counts */
export const uncertain = configure().withHandler(
  handlerFor(ReserveRoom, async (_command, _attributes, ctx) => {
    await rooms.publishEither(ctx, rooms.reserved)
    await rooms.publishAll(ctx, [new RoomFull()])
    await rooms.publishGeneric(ctx, new RoomFull())
    await rooms.publishAny(ctx, new RoomFull())
    await rooms.outbox.publish(new RoomFull())
    // A reply goes to a queue, not to a topic
    await ctx.reply(new RoomFull())
  })
)

class ReserveRoomHandler implements Handler<ReturnType<typeof ReserveRoom>> {
  readonly messageType = ReserveRoom

  constructor(private readonly checks: Checks) {}

  async handle(
    _message: unknown,
    _attributes: unknown,
    ctx: HandlerContext
  ): Promise<void> {
    await this.checks.run(ctx)
  }
}

class Checks {
  async run(ctx: HandlerContext): Promise<void> {
    await ctx.publish(RoomChecked())
  }

  /** Nothing calls it */
  async unused(ctx: HandlerContext): Promise<void> {
    await ctx.publish(NeverSent())
  }
}

export const withClassHandler = configure().withHandler(ReserveRoomHandler)

class RoomState extends WorkflowState {
  static readonly NAME = 'fixture/room-state'
  readonly $name = RoomState.NAME
}

const roomWorkflow = defineWorkflow(RoomState).startedBy(
  ReserveRoom,
  async (_command, _state, ctx) => {
    await ctx.publish(new RoomFull())
    return {}
  }
)

export const withWorkflow = configure().withWorkflow(roomWorkflow)

class ReserveRoomWorkflow extends Workflow<RoomState> {
  configureWorkflow(
    mapper: WorkflowMapper<RoomState, ReserveRoomWorkflow>
  ): void {
    mapper.withState(RoomState).startedBy(ReserveRoom, 'reserve')
  }

  async reserve(
    _command: unknown,
    _state: RoomState,
    _attributes: unknown,
    ctx: HandlerContext
  ): Promise<Partial<RoomState>> {
    await ctx.publish(RoomChecked())
    return {}
  }
}

export const withClassWorkflow = configure().withWorkflow(ReserveRoomWorkflow)

interface Notifier {
  arrived(ctx: HandlerContext): Promise<void>
  left(ctx: HandlerContext): Promise<void>
}

class EventNotifier implements Notifier {
  async arrived(ctx: HandlerContext): Promise<void> {
    await rooms.announce(ctx)
  }

  /** Nothing calls it, or the interface's */
  async left(ctx: HandlerContext): Promise<void> {
    await ctx.publish(NeverSent())
  }
}

const createNotifier = (): Notifier => new EventNotifier()

export const withInterface = configure().withHandler(
  handlerFor(ReserveRoom, async (_command, _attributes, ctx) =>
    createNotifier().arrived(ctx)
  )
)

const publishers = {
  full: async (ctx: HandlerContext) => ctx.publish(new RoomFull()),
  /** Nothing uses it */
  never: async (ctx: HandlerContext) => ctx.publish(NeverSent())
}

export const withObject = configure().withHandler(
  handlerFor(ReserveRoom, async (_command, _attributes, ctx) =>
    publishers.full(ctx)
  )
)

export const inTransaction = (bus: BusInstance): BusConfiguration => {
  void bus.transaction(async tx => tx.publish(new RoomFull()))
  void bus.send(new ChargeCard())
  return configure()
}

/** The handler could be for either */
const otherBus = Bus.configure().withSentMessages(RoomFull).asSendOnly().build()
export const besideAnotherBus = configure().withHandler(
  handlerFor(ReserveRoom, async () => otherBus.publish(new RoomFull()))
)
