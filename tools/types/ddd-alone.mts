// An application that has @node-ts/ddd and nothing else, which check-packages.mjs type checks and runs
import {
  Aggregate,
  defineRepository,
  DomainEvent,
  inMemoryStore,
  storeChecks,
  type AggregateStore
} from '@node-ts/ddd'

class OrderCancelled extends DomainEvent('OrderCancelled')<{
  reason: string
}> {}

interface OrderState {
  readonly id: string
  readonly status: 'open' | 'cancelled'
}

class Order extends Aggregate<OrderState, OrderCancelled> {
  cancel({ reason }: { reason: string }): void {
    this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
  }
}

/** Stands in for what a driver runs the queries of a transaction on */
interface Transaction {
  readonly name: string
}

const store: AggregateStore<OrderState, Transaction> =
  inMemoryStore<OrderState>()
const orders = defineRepository({ name: 'Order', aggregate: Order, store })
const transaction: Transaction = { name: 'transaction' }

await orders.add(transaction, new Order({ id: 'order-1', status: 'open' }))
const { state, events } = await orders.change(transaction, 'order-1', order =>
  order.cancel({ reason: 'Too slow' })
)
if (state.status !== 'cancelled' || events[0]?.reason !== 'Too slow') {
  throw new Error('The order should be cancelled, and say so')
}

const [loadsNothing] = storeChecks<OrderState, Transaction>({
  store,
  transaction: work => work(transaction),
  create: () => ({ id: 'order-2', status: 'open' }),
  change: ({ id }) => ({ id, status: 'cancelled' })
})
await loadsNothing?.run()
