import { Bus, handlerFor } from '@node-ts/bus-core'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { metrics } from '@opentelemetry/api'
import { messageTypes } from './message-types.generated.js'
import { ChargeCreditCard, ItemPurchased, ShipItem } from './messages/index.js'

// #region configure
// Scheduled messages are kept in Postgres until they're due, so a restart doesn't lose them
const persistence = new PostgresPersistence({
  connection: {
    connectionString: 'postgres://postgres:password@localhost:5432/postgres'
  },
  schemaName: 'workflows'
})

const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withPersistence(persistence)
  .withHandler(
    handlerFor(ChargeCreditCard, async command => {
      console.log('Charging card', command.creditCardToken)
    })
  )
  .build()

await bus.initialize()
// A started bus sends the scheduled messages in its persistence once they're due
await bus.start()
// #endregion configure

// #region deliver-after
// Sent in 30 seconds
await bus.send(
  ChargeCreditCard({ creditCardToken: 'tok_visa', amount: 1200 }),
  { deliverAfter: 30_000 }
)
// #endregion deliver-after

// #region deliver-at
// Sent at 9am UTC on the first of January
await bus.send(
  ChargeCreditCard({ creditCardToken: 'tok_visa', amount: 1200 }),
  { deliverAt: new Date('2030-01-01T09:00:00.000Z') }
)
// #endregion deliver-at

// #region from-a-handler
const COOLING_OFF_MS = 15 * 60 * 1_000

// Ships the item once the customer's 15 minutes to cancel have passed
export const itemPurchasedHandler = handlerFor(
  ItemPurchased,
  async (event, _attributes, ctx) => {
    await ctx.send(
      ShipItem({ itemId: event.itemId, customerId: event.customerId }),
      { deliverAfter: COOLING_OFF_MS }
    )
  }
)
// #endregion from-a-handler

// #region send-only
// Stores the message in Postgres. A started bus that uses the same schema sends it.
const sendOnlyBus = Bus.configure()
  .withPersistence(persistence)
  .asSendOnly()
  .build()

await sendOnlyBus.initialize()
await sendOnlyBus.send(
  ChargeCreditCard({ creditCardToken: 'tok_visa', amount: 1200 }),
  { deliverAfter: 60_000 }
)
// #endregion send-only

// #region dispatch-off
// Each service schedules messages, and leaves sending them to the scheduler
const ordersBus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withTransport(
    new RabbitMqTransport({
      queueName: 'orders-service',
      connectionString: 'amqp://guest:guest@localhost'
    })
  )
  .withPersistence(persistence)
  .withDelayedDelivery({ dispatch: false })
  .withHandler(itemPurchasedHandler)
  .build()
// #endregion dispatch-off

await ordersBus.initialize()
await ordersBus.start()

// #region scheduler
// Doesn't read a queue: it only sends the scheduled messages in the shared schema
const scheduler = Bus.configure()
  .withTransport(
    new RabbitMqTransport({
      queueName: 'scheduler',
      connectionString: 'amqp://guest:guest@localhost'
    })
  )
  .withPersistence(persistence)
  .asScheduler()
  .build()

await scheduler.initialize()
await scheduler.start()
// #endregion scheduler

// #region parking
// Stops trying to send a message once the transport has refused it 300 times, which takes about a day
const parkingBus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withPersistence(persistence)
  .withDelayedDelivery({ parkAfterRefusals: 300 })
  .withHandler(itemPurchasedHandler)
  .build()
// #endregion parking

await parkingBus.initialize()

// #region parked-messages
const parked = await parkingBus.listParkedMessages({
  messageName: ShipItem.NAME,
  limit: 50
})
for (const { id, refusals, error } of parked) {
  console.log(id, refusals, error.name, error.message)
}

// Once what the errors say is fixed. It returns the ids of those it made due again.
await parkingBus.replayParkedMessages({ ids: parked.map(({ id }) => id) })
// #endregion parked-messages

// #region parked-gauge
const MOST_COUNTED = 1_000

metrics
  .getMeter('my-app')
  .createObservableGauge('my_app.parked_messages')
  .addCallback(async result => {
    const { length } = await parkingBus.listParkedMessages({
      limit: MOST_COUNTED
    })
    result.observe(length)
  })
// #endregion parked-gauge
