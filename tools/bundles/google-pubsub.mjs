// The application that check-bundles.mjs bundles and runs to check that Google's client loads and creates its connections.
// It's apart from the others since an ES module needs one more option for it.
import { PubSub } from '@google-cloud/pubsub'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'

const transport = new GooglePubSubTransport(
  { queueName: 'bundled-service', projectId: 'bundled' },
  // Nothing listens there, and nothing is asked
  new PubSub({ projectId: 'bundled', apiEndpoint: 'http://127.0.0.1:1' })
)
await transport.connect()
await transport.dispose()
