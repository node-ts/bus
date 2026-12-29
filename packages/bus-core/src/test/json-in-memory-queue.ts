import { Message } from '@node-ts/bus-messages'
import { MessageSerializer } from '../serialization'
import { InMemoryQueue } from '../transport'
import { CoreDependencies } from '../util'

/**
 * An in-memory queue that writes and reads each message as JSON, as a broker's transport does
 */
export class JsonInMemoryQueue extends InMemoryQueue {
  private messageSerializer: MessageSerializer

  prepare(coreDependencies: CoreDependencies): void {
    super.prepare(coreDependencies)
    this.messageSerializer = coreDependencies.messageSerializer
  }

  async send(...[command, ...rest]: Parameters<InMemoryQueue['send']>) {
    return super.send(this.passThroughJson(command), ...rest)
  }

  async publish(...[event, ...rest]: Parameters<InMemoryQueue['publish']>) {
    return super.publish(this.passThroughJson(event), ...rest)
  }

  async sendToAddress(
    ...[address, message, ...rest]: Parameters<InMemoryQueue['sendToAddress']>
  ) {
    return super.sendToAddress(address, this.passThroughJson(message), ...rest)
  }

  private passThroughJson<TMessage extends Message>(message: TMessage) {
    return this.messageSerializer.deserialize(
      this.messageSerializer.serialize(message)
    ) as TMessage
  }
}
