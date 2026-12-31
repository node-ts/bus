import {
  Bus,
  defineWorkflow,
  HandlerContext,
  StartingWorkflowState,
  Workflow,
  WorkflowMapper
} from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { OrderPlaced, PaymentReceived, ShipOrder } from '../messages/index.js'
import { OrderPaymentState } from './order-payment-state.js'
import { ShipmentState } from './shipment-state.js'

// #region ignore
export const orderWorkflow = defineWorkflow(OrderPaymentState).startedBy(
  OrderPlaced,
  {
    lookup: message => message.orderId,
    mapsTo: 'orderId',
    // Another OrderPlaced for the order does nothing
    ifRunning: 'ignore'
  },
  // The state has its orderId already
  () => ({ status: 'awaiting-payment' as const })
)
// #endregion ignore

// #region function
const byOrderId = {
  lookup: (message: { orderId: string }) => message.orderId,
  mapsTo: 'orderId'
} as const

export const shipmentWorkflow = defineWorkflow(ShipmentState)
  .startedBy(
    OrderPlaced,
    { ...byOrderId, ifRunning: 'continue' },
    async ({ amount }, { orderId, isPaid }, ctx) => {
      if (!isPaid) {
        return { amount }
      }
      await ctx.send(ShipOrder({ orderId }))
      return ctx.complete({ amount })
    }
  )
  .startedBy(
    PaymentReceived,
    { ...byOrderId, ifRunning: 'continue' },
    async (_message, { orderId, amount }, ctx) => {
      if (amount === undefined) {
        return { isPaid: true }
      }
      await ctx.send(ShipOrder({ orderId }))
      return ctx.complete({ isPaid: true })
    }
  )
// #endregion function

// #region class
export class ShipmentWorkflow extends Workflow<ShipmentState> {
  configureWorkflow(
    mapper: WorkflowMapper<ShipmentState, ShipmentWorkflow>
  ): void {
    mapper
      .withState(ShipmentState)
      .startedBy(OrderPlaced, 'placed', { ...byOrderId, ifRunning: 'continue' })
      .startedBy(PaymentReceived, 'paid', {
        ...byOrderId,
        ifRunning: 'continue'
      })
  }

  async placed(
    { amount }: OrderPlaced,
    { orderId, isPaid }: StartingWorkflowState<ShipmentState, 'orderId'>,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ) {
    if (!isPaid) {
      return { amount }
    }
    await ctx.send(ShipOrder({ orderId }))
    return this.completeWorkflow({ amount })
  }

  async paid(
    _message: PaymentReceived,
    { orderId, amount }: StartingWorkflowState<ShipmentState, 'orderId'>,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ) {
    if (amount === undefined) {
      return { isPaid: true }
    }
    await ctx.send(ShipOrder({ orderId }))
    return this.completeWorkflow({ isPaid: true })
  }
}
// #endregion class

// #region early
orderWorkflow.when(
  PaymentReceived,
  {
    lookup: message => message.orderId,
    mapsTo: 'orderId',
    // It may arrive before the OrderPlaced that starts the workflow
    ifNotFound: 'retry'
  },
  () => ({ status: 'paid' as const })
)
// #endregion early

// #region register
const bus = Bus.configure()
  .withPersistence(
    new PostgresPersistence({
      connection: { connectionString: process.env.POSTGRES_URL },
      schemaName: 'workflows'
    })
  )
  // Saves the state and sends the messages together
  .withOutbox()
  .withWorkflow(shipmentWorkflow)
  .build()
// #endregion register

await bus.initialize()
