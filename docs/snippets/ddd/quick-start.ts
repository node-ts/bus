import { Bus } from '@node-ts/bus-core'
import { defineEvent } from '@node-ts/bus-messages'
import { Aggregate, defineRepository, inMemoryStore } from '@node-ts/ddd'

// What happened, in the words of this service
class OrderCancelled {
  readonly type = 'OrderCancelled'
}

interface OrderState {
  readonly id: string
  readonly status: 'open' | 'paid' | 'cancelled'
}

// The rules. Nothing here knows the bus or the database.
class Order extends Aggregate<OrderState, OrderCancelled> {
  cancel(): void {
    if (this.state.status === 'paid') {
      throw new Error("A paid order can't be cancelled")
    }
    this.record(new OrderCancelled(), { ...this.state, status: 'cancelled' })
  }
}

// What other services are told
const messages = {
  OrderCancelled: defineEvent('sales/order-cancelled')<{ orderId: string }>()
}

const orders = defineRepository<Order>({
  name: 'Order',
  aggregate: Order,
  store: inMemoryStore<OrderState>({ id: 'order-1', status: 'open' }),
  publish: {
    OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id })
  }
})

const bus = Bus.configure().withOutbox().build()
await bus.initialize()

// Loads the order, cancels it, saves it and publishes the event, in one transaction
const { status } = await bus.transaction(async ctx =>
  orders.change(ctx, 'order-1', order => order.cancel())
)
console.log(`The order is ${status}`)
await bus.dispose()
