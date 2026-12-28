import { ConsumeMessage } from 'amqplib'
import { EventEmitter } from 'node:events'

const refusal = (code: number, reason = `Refused with ${code}`) =>
  Object.assign(new Error(reason), { code })

/**
 * A broker that accepts everything, other than what a test has it refuse. Its service queue is called `orders`. Have
 * `amqplib`'s `connect` return its `connection`.
 */
export class FakeBroker {
  /**
   * Refuses to check and declare the service queue, as when the node that has it is down
   */
  isQueueMissing = false
  /**
   * Has no service queue until that's declared again, as when the node that had it was removed from the cluster
   */
  isQueueGone = false
  /**
   * What it says when it refuses the service queue
   */
  missingReason: string | undefined
  /**
   * Loses the channel of each request to check or declare the service queue, before it answers
   */
  losesChecks = false
  /**
   * The name of an exchange the user may no longer declare
   */
  forbiddenExchange: string | undefined
  /**
   * Doesn't answer what's published, as when a queue is slow to write it
   */
  isSlowToConfirm = false
  /**
   * Can't be connected to, so no channel can be opened
   */
  isUnreachable = false
  /**
   * What a channel for sends waits for before it's opened, or fails to
   */
  confirmChannelOpening: Promise<void> | undefined
  /**
   * How often the service queue was checked
   */
  queueChecks = 0
  /**
   * How often the service queue was declared, or refused
   */
  queueDeclares = 0
  /**
   * The exchanges bound to the service queue
   */
  readonly bindings = new Set<string>()
  /**
   * The exchange of each message that was sent while it wasn't bound to the service queue. RabbitMQ confirms those, then
   * drops them.
   */
  readonly sentUnbound: string[] = []
  /**
   * How many channels that were consumed on were still open when the connection closed. RabbitMQ never gets the acks that
   * are still buffered for them.
   */
  leftOpen: number | undefined
  /**
   * The exchange or queue of each message that was sent
   */
  readonly sent: string[] = []
  /**
   * The headers of the last message that was sent
   */
  lastHeaders: Record<string, unknown> | undefined
  /**
   * The queues that refuse what's sent to them, as when they're full
   */
  refuses: string[] = []
  /**
   * How many messages were acked
   */
  acked = 0
  /**
   * How many messages were returned to the service queue
   */
  returned = 0
  readonly connection = Object.assign(new EventEmitter(), {
    close: async () => {
      this.leftOpen ??= this.channels.filter(
        ({ deliver, isClosed }) => deliver && !isClosed
      ).length
    },
    createChannel: async () => this.open(),
    createConfirmChannel: async () => {
      await this.confirmChannelOpening
      return this.open()
    }
  })
  private readonly channels: FakeChannel[] = []

  /**
   * The channel that was last consumed on
   */
  get consuming(): FakeChannel {
    return this.channels.filter(({ deliver }) => deliver).at(-1)!
  }

  /**
   * Loses the connection, and everything that was declared
   */
  async crash(): Promise<void> {
    this.isUnreachable = true
    this.bindings.clear()
    await Promise.all(this.channels.map(async channel => channel.close()))
  }

  private open(): FakeChannel {
    if (this.isUnreachable) {
      throw new Error('Connection lost')
    }
    const channel = new FakeChannel(this)
    this.channels.push(channel)
    return channel
  }
}

class FakeChannel extends EventEmitter {
  deliver: ((message: ConsumeMessage | null) => void) | undefined
  consumerTag: string | undefined
  isClosed = false
  readonly connection = { serverProperties: { version: '4.3.0' } }

  constructor(private readonly broker: FakeBroker) {
    super()
  }

  prefetch = async () => undefined
  cancel = async () => undefined
  ack = () => {
    this.broker.acked++
  }
  nack = () => {
    this.broker.returned++
  }
  checkExchange = async () => undefined

  assertExchange = async (name: string) => {
    if (name === this.broker.forbiddenExchange) {
      throw refusal(403)
    }
  }

  assertQueue = async (name: string) => {
    if (name === 'orders') {
      this.broker.queueDeclares++
      this.loseCheck()
      if (this.broker.isQueueMissing) {
        throw refusal(404, this.broker.missingReason)
      }
      this.broker.isQueueGone = false
    }
  }

  bindQueue = async (queue: string, exchange: string) => {
    if (queue === 'orders') {
      this.broker.bindings.add(exchange)
    }
  }

  checkQueue = async (name: string) => {
    if (name === 'orders') {
      this.broker.queueChecks++
      this.loseCheck()
      if (this.broker.isQueueMissing) {
        throw refusal(404, this.broker.missingReason)
      }
      if (this.broker.isQueueGone) {
        throw refusal(404, "NOT_FOUND - no queue 'orders' in vhost '/'")
      }
    }
  }

  consume = async (
    _queue: string,
    deliver: (message: ConsumeMessage | null) => void,
    { consumerTag }: { consumerTag: string }
  ) => {
    this.deliver = deliver
    this.consumerTag = consumerTag
  }

  publish = (
    exchange: string,
    routingKey: string,
    _content: Buffer,
    { headers }: { headers?: Record<string, unknown> },
    confirm: (error?: Error) => void
  ) => {
    if (this.broker.refuses.includes(exchange || routingKey)) {
      setImmediate(() => confirm(new Error('nack')))
      return
    }
    this.broker.sent.push(exchange || routingKey)
    this.broker.lastHeaders = headers
    if (exchange && !this.broker.bindings.has(exchange)) {
      this.broker.sentUnbound.push(exchange)
    }
    if (!this.broker.isSlowToConfirm) {
      setImmediate(() => confirm())
    }
  }

  close = async () => {
    if (!this.isClosed) {
      this.isClosed = true
      this.emit('close')
    }
  }

  private loseCheck(): void {
    if (this.broker.losesChecks) {
      throw new Error('Channel ended, no reply will be forthcoming')
    }
  }
}
