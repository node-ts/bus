import type { ConfigService } from '@nestjs/config'
import type { Transport } from '@node-ts/bus-core'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'

/**
 * Sends and receives messages with Google Cloud Pub/Sub. Google's client finds its credentials by itself, and reads
 * PUBSUB_EMULATOR_HOST from the environment. On Google Cloud, don't set that: it's for the emulator, which needs no
 * credentials.
 * @see https://node-ts.github.io/bus/transports/google-pubsub
 */
export const createTransport = (config: ConfigService): Transport =>
  new GooglePubSubTransport({
    projectId: config.getOrThrow('GOOGLE_CLOUD_PROJECT'),
    queueName: 'my-service',
    // Where messages go once they've failed too often
    deadLetterQueueName: 'my-service'
  })
