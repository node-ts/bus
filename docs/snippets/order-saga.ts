import { Bus, defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'

const OrderPlaced = defineEvent('shop/order-placed')<{ id: string }>()
const OrderPaid = defineEvent('shop/order-paid')<{ id: string }>()
const PaymentOverdue = defineCommand('shop/payment-overdue')<{ id: string }>()

class OrderState extends WorkflowState {
  static readonly NAME = 'shop/order-state'
  readonly $name = OrderState.NAME
  id!: string
}

const orderSaga = defineWorkflow(OrderState)
  .startedBy(OrderPlaced, async ({ id }, _order, ctx) => {
    // The timeout: 5 seconds here, but it could be 30 days
    await ctx.send(PaymentOverdue({ id }), { deliverAfter: 5_000 })
    return { id } // Saved for the next step. If this throws, nothing is sent
  })
  // `lookup` reads the order's id from the event; `mapsTo` is the field it matches
  .when(OrderPaid, { lookup: e => e.id, mapsTo: 'id' }, (_e, order, ctx) => {
    console.log(`Shipping ${order.id}`)
    return ctx.complete()
  })
  // Needs no lookup: it comes back to the order that sent it
  .when(PaymentOverdue, (_command, order, ctx) => {
    console.log(`Cancelling ${order.id}, which wasn't paid for in time`)
    return ctx.complete()
  })

const bus = Bus.configure().withWorkflow(orderSaga).build()
await bus.initialize()
await bus.start()
await bus.publish(OrderPlaced({ id: 'order-1' }))
await bus.publish(OrderPlaced({ id: 'order-2' }))
await bus.publish(OrderPaid({ id: 'order-1' }))
