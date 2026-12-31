import { PubSub } from '@google-cloud/pubsub'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'

export const transport = new GooglePubSubTransport(
  { queueName: 'reservations-service' },
  new PubSub({
    projectId: 'my-project',
    keyFilename: '/run/secrets/google.json'
  })
)
