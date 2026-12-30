import {
  InMemoryQueue,
  TransportInitializationOptions
} from '@node-ts/bus-core'

/**
 * An in-memory queue that, as a broker's transport does, fails to initialize if it lacks a subscription the bus needs
 */
export class CheckingQueue extends InMemoryQueue {
  /**
   * @param subscriptions the names of the messages it has been provisioned for
   */
  constructor(private readonly subscriptions: string[]) {
    super()
  }

  async initialize(options: TransportInitializationOptions): Promise<void> {
    const missing = options.handledMessageNames.filter(
      name => !this.subscriptions.includes(name)
    )
    if (missing.length) {
      throw new Error(`Missing subscriptions: ${missing.join(', ')}`)
    }
    await super.initialize(options)
  }
}
