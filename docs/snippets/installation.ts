import { Bus } from '@node-ts/bus-core'

const bus = Bus.configure().build()

// Check that the queues and subscriptions the bus needs exist, then start handling messages
await bus.initialize()
await bus.start()
