import { PubSub } from '@google-cloud/pubsub'
import { Bus } from '@node-ts/bus-core'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'

/**
 * Closes a bus whose broker has stopped answering, then has nothing more to do, so the process should end
 */
const { PROJECT_ID, API_ENDPOINT, IS_STARTED } = process.env

const transport = new GooglePubSubTransport(
  { queueName: 'closing-service', projectId: PROJECT_ID },
  new PubSub({ projectId: PROJECT_ID, apiEndpoint: API_ENDPOINT })
)
const bus = Bus.configure().withTransport(transport).withAutoProvision().build()

const next = async () =>
  new Promise(resolve => process.once('message', resolve))
const outOfTime = { signal: AbortSignal.abort() }

if (IS_STARTED === 'true') {
  await bus.initialize()
  await bus.start()
  process.send!('ready')
  await next()
  const stopping = bus.stop()
  await transport.dispose(outOfTime)
  await stopping
} else {
  const initializing = bus.initialize().catch(() => undefined)
  process.send!('ready')
  await next()
  await transport.dispose(outOfTime)
  await initializing
}
process.disconnect()
