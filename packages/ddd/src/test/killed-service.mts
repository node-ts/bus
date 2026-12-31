// A service that pays for an order, and kills itself at the moment that KILLED_AT names. Without one, it runs until it
// has handled OrderPaid, and tells its parent how often it did. For killed-service.integration.ts.
import { Bus, handlerFor } from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'
import {
  PostgresPersistence,
  PostgresTransport,
  postgresTransaction
} from '@node-ts/bus-postgres'
import { defineRepository, type BusContext } from '@node-ts/ddd'
import { setTimeout as sleep } from 'node:timers/promises'

interface OrderState {
  readonly id: string
  readonly status: string
}

const { POSTGRES_URL, SCHEMA_NAME, KILLED_AT } = process.env
const ORDER_ID = 'order-1'

const PayOrder = defineCommand('@node-ts/ddd/killed/pay-order')<{
  orderId: string
}>()
const OrderPaid = defineEvent('@node-ts/ddd/killed/order-paid')<{
  orderId: string
}>()

const killAt = async (moment: string): Promise<void> => {
  if (KILLED_AT === moment) {
    process.kill(process.pid, 'SIGKILL')
    // It takes a moment to arrive
    await sleep(60_000)
  }
}

const orders = defineRepository<OrderState, { type: 'OrderPaid' }, BusContext>({
  name: 'Order',
  store: {
    load: async (ctx, id) => {
      const { rows } = await postgresTransaction(ctx).query(
        'select status, version from orders where id = $1',
        [id]
      )
      const [{ status, version }] = rows as {
        status: string
        version: number
      }[]
      return { state: { id, status }, version }
    },
    insert: async () => false,
    update: async (ctx, { id, status }, { from, to }) => {
      const { rowCount } = await postgresTransaction(ctx).query(
        'update orders set status = $2, version = $3 where id = $1 and version = $4',
        [id, status, to, from]
      )
      await killAt('between-save-and-publish')
      return rowCount === 1
    }
  },
  publish: { OrderPaid: (_event, { id }) => OrderPaid({ orderId: id }) }
})

const connection = {
  connectionString: POSTGRES_URL!,
  options: `-c search_path=${SCHEMA_NAME}`
}

class KilledTransport extends PostgresTransport {
  override async publish(
    ...args: Parameters<PostgresTransport['publish']>
  ): Promise<void> {
    await killAt('between-commit-and-send')
    return super.publish(...args)
  }
}

let numPaid = 0
const bus = Bus.configure()
  .withTransport(
    new KilledTransport({
      queueName: 'orders',
      schemaName: SCHEMA_NAME!,
      connection,
      // How long the message of a killed process stays hidden
      visibilityTimeoutMs: 1_000
    })
  )
  .withPersistence(
    new PostgresPersistence({ connection, schemaName: SCHEMA_NAME! })
  )
  .withOutbox()
  .withAutoProvision()
  .withHandler(
    handlerFor(PayOrder, async ({ orderId }, _attributes, ctx) => {
      await orders.change(ctx, orderId, order =>
        order.status === 'paid'
          ? { state: order, events: [] }
          : {
              state: { ...order, status: 'paid' },
              events: [{ type: 'OrderPaid' }]
            }
      )
    }),
    handlerFor(OrderPaid, async () => {
      numPaid++
    })
  )
  .build()

await bus.initialize()
if (KILLED_AT) {
  await bus.send(PayOrder({ orderId: ORDER_ID }))
}
await bus.start()
while (!numPaid) {
  await sleep(100)
}
// Long enough for another, if there is one
await sleep(3_000)
await bus.dispose()
process.send!(numPaid)
process.disconnect()
