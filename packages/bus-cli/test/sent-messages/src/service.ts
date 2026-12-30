import {
  Bus,
  handlerFor,
  InMemoryQueue,
  ProvisioningPlan,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { ReserveRoom, RoomReserved } from './messages.js'

/**
 * An in-memory queue that says it has a topic for each message, without creating anything
 */
class TopicQueue extends InMemoryQueue {
  readonly hasMessageTopics = true

  async provision({
    messageNames
  }: TransportProvisionOptions): Promise<ProvisioningPlan> {
    return {
      adapter: 'TopicQueue',
      resources: messageNames.map(name => ({ type: 'topic', name }))
    }
  }
}

export default Bus.configure()
  .withTransport(new TopicQueue())
  .withHandler(
    handlerFor(ReserveRoom, async ({ room }, _attributes, ctx) =>
      ctx.publish(RoomReserved({ room }))
    )
  )
