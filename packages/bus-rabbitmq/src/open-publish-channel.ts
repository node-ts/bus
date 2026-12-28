import { Logger, serializeError } from '@node-ts/bus-core'
import { ConfirmChannel } from 'amqplib'
import { isRefused } from './broker-error'
import { RabbitMqConnectionRecoveryFailed } from './error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqServiceQueue } from './rabbitmq-service-queue'

/**
 * Opens a channel for the publisher, waiting for the connection to be back if it was lost, and declares the topology
 * on it when the bus provisioned at startup. Otherwise the broker could confirm a message, and then drop it because its
 * queue isn't bound again yet. If the broker refuses the topology, such as when the service queue was recreated with
 * other arguments, the channel is opened without it, for the messages that don't need it.
 * @param connection the connection to open it on
 * @param serviceQueue declares the topology, and knows whether the broker refused it
 * @param logger the transport's logger
 * @throws RabbitMqConnectionRecoveryFailed once it can't be opened
 */
export const openPublishChannel = async (
  connection: RabbitMqConnection,
  serviceQueue: RabbitMqServiceQueue,
  logger: Logger
): Promise<ConfirmChannel> => {
  const { enabled, maxRetries } = connection.recovery
  let isTopologyRefused = false
  for (let attempt = 1; ; attempt++) {
    if (connection.failure) {
      throw connection.failure
    }
    try {
      const channel = await connection.createConfirmChannel()
      // The publisher logs what it closes with. Without a listener, an error would crash the process.
      channel.on('error', () => undefined)
      let isClosed = false
      channel.on('close', () => (isClosed = true))
      try {
        // Fails if the channel closed before it could be listened for
        await channel.prefetch(0)
        if (!isTopologyRefused) {
          await serviceQueue.restoreOn(channel)
        }
        if (isClosed) {
          // Its last reply and its close can arrive together
          throw new Error('The channel closed as it was opened')
        }
      } catch (error) {
        abandonChannel(channel)
        throw error
      }
      return channel
    } catch (error) {
      if (connection.failure) {
        throw connection.failure
      }
      if (
        serviceQueue.refusal &&
        !connection.isClosing &&
        !isTopologyRefused &&
        isRefused(error)
      ) {
        isTopologyRefused = true
        continue
      }
      // Another connection may be to a broker that lost the topology and accepts it
      isTopologyRefused = false
      if (connection.isClosing || attempt > (enabled ? maxRetries : 0)) {
        throw new RabbitMqConnectionRecoveryFailed(error)
      }
      logger.warn(
        'Could not open a RabbitMQ channel to send messages on. Trying again',
        { attempt, error: serializeError(error) }
      )
      await connection.waitBeforeRecovering(attempt)
    }
  }
}
