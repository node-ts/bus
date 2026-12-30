import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { TestCommand } from '../test'
import { InMemoryMessage, InMemoryQueue, TransportMessage } from '../transport'
import { sleep } from '../util'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

const LEASE_MS = 60

/**
 * An in-memory queue that the bus renews messages on, though it never delivers one again by itself
 */
class RenewableQueue extends InMemoryQueue {
  readonly leaseMs = LEASE_MS
  readonly events = new EventEmitter()
  numRenewed = 0
  numRenewedInSettling = 0
  abandonedDeliveries = 0

  /**
   * Settling a message takes until a renewal would have come
   */
  private async settle(): Promise<void> {
    const { numRenewed } = this
    await sleep(LEASE_MS)
    this.numRenewedInSettling += this.numRenewed - numRenewed
  }

  async deleteMessage(
    message: TransportMessage<InMemoryMessage>
  ): Promise<void> {
    await this.settle()
    await super.deleteMessage(message)
  }

  async fail(...args: Parameters<InMemoryQueue['fail']>): Promise<void> {
    await this.settle()
    await super.fail(...args)
  }

  async readNextMessage(): Promise<
    TransportMessage<InMemoryMessage> | undefined
  > {
    const message = await super.readNextMessage()
    return (
      message && { ...message, abandonedDeliveries: this.abandonedDeliveries }
    )
  }

  async renewLease(_: TransportMessage<InMemoryMessage>): Promise<boolean> {
    this.numRenewed++
    this.events.emit('renewed')
    return true
  }
}

describe('BusInstance', () => {
  let queue: RenewableQueue
  let bus: BusInstance

  const createBus = async (
    configure: (configuration: BusConfiguration) => BusConfiguration
  ) => {
    queue = new RenewableQueue()
    bus = configure(
      Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(queue)
    ).build()
    await bus.initialize()
  }

  afterEach(async () => bus.dispose())

  describe('when a message is being handled', () => {
    it('should renew its lease until it is settled', async () => {
      await createBus(configuration =>
        configuration.withHandler(
          handlerFor(TestCommand, async () => {
            await once(queue.events, 'renewed')
            await once(queue.events, 'renewed')
          })
        )
      )
      await bus.start()
      await bus.send(new TestCommand())
      await queue.idle()
      expect(queue.numRenewed).toEqual(2)
      expect(queue.numRenewedInSettling).toEqual(0)
    })

    it('should not renew one that is dead-lettered unhandled, since it was abandoned too often', async () => {
      await createBus(configuration =>
        configuration.withHandler(handlerFor(TestCommand, () => undefined))
      )
      queue.abandonedDeliveries = 10
      await bus.start()
      await bus.send(new TestCommand())
      await queue.idle()
      expect(queue.deadLetterQueueDepth).toEqual(1)
      expect(queue.numRenewed).toEqual(0)
    })
  })

  describe('when a message comes from a receiver, whose host holds it', () => {
    it('should not renew it, or tell its handler that its lease ends', async () => {
      let signal: AbortSignal | undefined
      await createBus(configuration =>
        configuration
          .withHandler(
            handlerFor(TestCommand, async (_message, _attributes, ctx) => {
              signal = ctx.signal
              await sleep(2 * LEASE_MS)
            })
          )
          .withReceiver({
            receive: async () => ({
              id: undefined,
              domainMessage: new TestCommand(),
              attributes: { attributes: {}, stickyAttributes: {} },
              raw: {},
              failedAttempts: 0
            })
          })
      )
      await bus.receive({})
      expect(queue.numRenewed).toEqual(0)
      expect(signal!.aborted).toEqual(false)
    })
  })
})
