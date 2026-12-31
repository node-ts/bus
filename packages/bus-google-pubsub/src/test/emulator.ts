import type { protos } from '@google-cloud/pubsub'
import { PubSub } from '@google-cloud/pubsub'
import { ServerAddress } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import {
  GooglePubSubMessage,
  toGooglePubSubMessage
} from '../google-pubsub-message'

/**
 * Where the emulator listens. Tests never fall back to Google.
 */
export const emulatorHost = process.env.PUBSUB_EMULATOR_HOST || 'localhost:8085'

export const emulatorAddress = (): ServerAddress => {
  const { hostname, port } = new URL(`http://${emulatorHost}`)
  return { host: hostname, port: Number(port) }
}

/**
 * A client of the emulator, or of what's in front of it
 */
export const createEmulatorClient = (
  projectId: string,
  { host, port }: ServerAddress = emulatorAddress()
): PubSub => new PubSub({ projectId, apiEndpoint: `http://${host}:${port}` })

/**
 * A project of its own for a test file. The emulator makes one of any name.
 */
export const createProjectId = (): string => `test-${randomUUID().slice(0, 18)}`

/**
 * Deletes every topic and subscription of a project
 */
export const deleteAll = async (pubsub: PubSub): Promise<void> => {
  const [subscriptions] = await pubsub.getSubscriptions()
  await Promise.all(subscriptions.map(async each => each.delete()))
  const [topics] = await pubsub.getTopics()
  await Promise.all(topics.map(async each => each.delete()))
}

/**
 * Waits for messages in a subscription, then takes all there are
 */
export const takeAll = async (
  pubsub: PubSub,
  subscription: string
): Promise<GooglePubSubMessage[]> => {
  const { v1 } = await import('@google-cloud/pubsub')
  const client = new v1.SubscriberClient({
    ...(await pubsub.getClientConfig())
  })
  try {
    const taken: GooglePubSubMessage[] = []
    while (true) {
      const [{ receivedMessages }]: [
        protos.google.pubsub.v1.IPullResponse,
        ...unknown[]
      ] = await client.pull({
        subscription,
        maxMessages: 1_000,
        returnImmediately: taken.length > 0
      })
      if (!receivedMessages?.length) {
        if (taken.length) {
          return taken
        }
        continue
      }
      await client.acknowledge({
        subscription,
        ackIds: receivedMessages.map(({ ackId }) => ackId!)
      })
      taken.push(
        ...receivedMessages.map(each =>
          toGooglePubSubMessage(subscription, each)
        )
      )
    }
  } finally {
    await client.close()
  }
}
