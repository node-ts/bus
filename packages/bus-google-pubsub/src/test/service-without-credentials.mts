import { Bus } from '@node-ts/bus-core'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'

/**
 * Tells how `initialize()` rejects, then keeps running for long enough that an error which nothing handles would end it
 */
const bus = Bus.configure()
  .withTransport(
    new GooglePubSubTransport({
      queueName: 'billing',
      projectId: process.env.PROJECT_ID
    })
  )
  .build()

const error: unknown = await bus.initialize().catch((e: unknown) => e)
process.send!((error as Error).constructor.name)
await new Promise(resolve => setTimeout(resolve, 500))
await bus.dispose()
process.disconnect()
