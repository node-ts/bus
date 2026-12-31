import {
  Bus,
  defaultRecoverability,
  FAILURE_HEADER,
  fromFailureHeader,
  Handler,
  HandlerContext,
  handlerContext,
  handlerFor,
  InMemoryQueue,
  testWorkflow,
  workflowContext,
  WorkflowStatus
} from '@node-ts/bus-core'
import {
  MessageAttributes,
  messageAttributes,
  MessageOf
} from '@node-ts/bus-messages'
import { deepStrictEqual, strictEqual } from 'node:assert'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { messageTypes } from './message-types.generated.js'
import {
  CancelOrder,
  ChargeCreditCard,
  CreditCardCharged,
  OrderPlaced,
  OrderShipped,
  PaymentReceived,
  PaymentTimedOut,
  ReserveRoom,
  RoomReserved,
  ShipOrder
} from './messages/index.js'
import {
  orderPaymentWorkflow,
  OrderPaymentWorkflow,
  TIME_TO_PAY_MS
} from './timeouts.js'
import { OrderPaymentState } from './workflows/order-payment-state.js'

// #region function-handler
const ctx = handlerContext()

await reserveRoomHandler.messageHandler(
  ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }),
  messageAttributes(),
  ctx
)

deepStrictEqual(ctx.published, [
  {
    message: RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' }),
    options: {}
  }
])
deepStrictEqual(ctx.sent, [])
// Narrowed to RoomReserved, so its fields can be read
strictEqual(ctx.publishedOf(RoomReserved)[0].message.bookingId, 'booking-1')
// #endregion function-handler

// #region class-handler
interface PaymentGateway {
  charge(creditCardToken: string, amount: number): Promise<Date>
}

export class ChargeCreditCardHandler implements Handler<ChargeCreditCard> {
  constructor(private readonly gateway: PaymentGateway) {}

  get messageType() {
    return ChargeCreditCard
  }

  async handle(
    { creditCardToken, amount }: ChargeCreditCard,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ) {
    if (amount <= 0) {
      // Retrying won't make the amount valid, so dead-letter it straight away
      await ctx.failMessage()
      return
    }
    const chargedAt = await this.gateway.charge(creditCardToken, amount)
    await ctx.publish(CreditCardCharged({ creditCardToken, amount, chargedAt }))
  }
}
// #endregion class-handler

// #region class-handler-test
const chargedAt = new Date('2030-01-01T09:00:00Z')
// A plain object stands in for the gateway
const sut = new ChargeCreditCardHandler({ charge: async () => chargedAt })

const charged = handlerContext()
await sut.handle(
  ChargeCreditCard({ creditCardToken: 'tok_1', amount: 25 }),
  messageAttributes(),
  charged
)
deepStrictEqual(charged.published, [
  {
    message: CreditCardCharged({
      creditCardToken: 'tok_1',
      amount: 25,
      chargedAt
    }),
    options: {}
  }
])

const invalid = handlerContext()
await sut.handle(
  ChargeCreditCard({ creditCardToken: 'tok_1', amount: 0 }),
  messageAttributes(),
  invalid
)
strictEqual(invalid.messageFailed, true)
deepStrictEqual(invalid.published, [])
// #endregion class-handler-test

// #region workflow-handler
const workflowCtx = workflowContext<OrderPaymentState>()

await orderPaymentWorkflow.startedByHandler(OrderPlaced)(
  OrderPlaced({ orderId: 'order-1', amount: 120 }),
  new OrderPaymentState(),
  workflowCtx
)

deepStrictEqual(workflowCtx.sent, [
  {
    message: PaymentTimedOut({ orderId: 'order-1' }),
    options: { deliverAfter: TIME_TO_PAY_MS }
  }
])
// #endregion workflow-handler

// #region scenario
const scenario = testWorkflow(orderPaymentWorkflow)

const placed = await scenario.when(
  OrderPlaced({ orderId: 'order-1', amount: 120 })
)
strictEqual(placed.state?.status, 'awaiting-payment')

// Found by its custom mapping on orderId
const paid = await scenario.when(PaymentReceived({ orderId: 'order-1' }))
deepStrictEqual(
  paid.sent.map(sent => sent.message),
  [ShipOrder({ orderId: 'order-1' })]
)

// Found by the workflowId that ShipOrder carried, as a reply to it would be
const shipped = await scenario.when(OrderShipped({ orderId: 'order-1' }))
strictEqual(shipped.status, WorkflowStatus.Complete)
strictEqual(shipped.state?.status, 'shipped')
// #endregion scenario

// #region timeout
const unpaid = testWorkflow(OrderPaymentWorkflow)
await unpaid.when(OrderPlaced({ orderId: 'order-2', amount: 80 }))

const [timedOut] = await unpaid.advanceTime(TIME_TO_PAY_MS)
strictEqual(timedOut.sentOf(CancelOrder)[0].message.orderId, 'order-2')
strictEqual(timedOut.state?.status, 'cancelled')
// #endregion timeout

// #region given
const alreadyPaid = await testWorkflow(OrderPaymentWorkflow)
  .given({ orderId: 'order-3', status: 'paid' })
  .when(PaymentTimedOut({ orderId: 'order-3' }))

// The timeout ignored itself
deepStrictEqual(alreadyPaid.sent, [])
strictEqual(alreadyPaid.state?.status, 'paid')
// #endregion given

// #region idle
const queue = new InMemoryQueue()
const reserved: MessageOf<typeof RoomReserved>[] = []
const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withTransport(queue)
  .withHandler(reserveRoomHandler)
  .withHandler(
    handlerFor(RoomReserved, event => {
      reserved.push(event)
    })
  )
  .build()
await bus.initialize()
await bus.start()

await bus.send(ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }))
// Resolves once ReserveRoom, and the RoomReserved its handler published, are
// handled
await queue.idle()

deepStrictEqual(reserved, [
  RoomReserved({ roomId: 'room-1', bookingId: 'booking-1' })
])
await bus.dispose()
// #endregion idle

// #region dead-letters
const failingQueue = new InMemoryQueue()
const failingBus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withTransport(failingQueue)
  // Without a delay, so the test doesn't wait between attempts
  .withRecoverability(defaultRecoverability({ maxAttempts: 3, delay: 0 }))
  .withHandler(
    handlerFor(ReserveRoom, () => {
      throw new Error('No rooms left')
    })
  )
  .build()
await failingBus.initialize()
await failingBus.start()

await failingBus.send(ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }))
await failingQueue.idle()

const [deadLetter] = failingQueue.deadLetterQueue
deepStrictEqual(
  deadLetter.domainMessage,
  ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' })
)
const failure = fromFailureHeader(deadLetter.raw.headers[FAILURE_HEADER])
strictEqual(failure?.failedAttempts, 3)
await failingBus.dispose()
// #endregion dead-letters
