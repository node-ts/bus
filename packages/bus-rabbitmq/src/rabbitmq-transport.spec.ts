import {
  Bus,
  BusInstance,
  createMessageFailure,
  handlerFor,
  Logger,
  MessageSerializer,
  ProvisioningPlan,
  PruneResourcesMissing,
  PruningPlan,
  TransportHeaderReserved,
  TransportOutgoingMessage,
  TransportPruneOptions
} from '@node-ts/bus-core'
import { defineCommand, defineEvent, Message } from '@node-ts/bus-messages'
import { connect, ConsumeMessage } from 'amqplib'
import { EventEmitter } from 'events'
import { IMock, It, Mock, Times } from 'typemoq'
import {
  RabbitMqConnectionRecoveryFailed,
  RabbitMqManagementUrlMissing,
  RabbitMqResourceCheckRefused,
  RabbitMqTopologyRefused
} from './error'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { withLimits } from './rabbitmq-limits'
import {
  RabbitMqManagementBinding,
  RabbitMqManagementClient
} from './rabbitmq-management-client'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import { TestCommand } from './test'

/**
 * Writes and reads messages as plain JSON
 */
const messageSerializer: MessageSerializer = {
  serialize: message => JSON.stringify(message),
  deserialize: body => JSON.parse(body) as Message
}

jest.mock('amqplib', () => ({
  ...jest.requireActual<object>('amqplib'),
  connect: jest.fn()
}))

/**
 * Has the next transport that connects get this connection
 */
const connectTo = <TConnection extends object>(connection: TConnection) => {
  const connected = Object.assign(
    new EventEmitter(),
    { close: async () => undefined },
    connection
  )
  jest.mocked(connect).mockResolvedValue(connected as any)
  return connected
}

const reservedHeaderNames = [
  'attributes',
  'stickyAttributes',
  'sentAt',
  'failedAttempts',
  'bus-failure',
  'droppedHeaders',
  'deadLetterPending',
  'x-death',
  'x-first-death-reason',
  'x-last-death-queue'
]

/**
 * A message to check, before a test sets its headers
 */
const outgoing: TransportOutgoingMessage = {
  message: new TestCommand('value'),
  attributes: { attributes: {}, stickyAttributes: {} },
  headers: {}
}

describe('RabbitMqTransport', () => {
  // The headers are checked before the transport connects, so no broker is needed
  const sut = new RabbitMqTransport({
    queueName: '@node-ts/bus-rabbitmq-reserved-header-test',
    connectionString: 'amqp://guest:guest@0.0.0.0'
  })

  describe.each(reservedHeaderNames)(
    'when checking send options with a header named %s',
    headerName => {
      let error: unknown

      beforeEach(() => {
        try {
          sut.assertSendable({
            ...outgoing,
            headers: { [headerName]: 'value' }
          })
        } catch (e) {
          error = e
        }
      })

      it('should throw TransportHeaderReserved', () => {
        expect(error).toBeInstanceOf(TransportHeaderReserved)
        expect(error).toMatchObject({
          headerName,
          transportName: 'RabbitMqTransport'
        })
      })
    }
  )

  describe.each(reservedHeaderNames)(
    'when sending a message with a header named %s',
    headerName => {
      let error: unknown

      beforeEach(async () => {
        error = await sut
          .send(
            new TestCommand('reserved'),
            { attributes: {}, stickyAttributes: {} },
            { headers: { [headerName]: 'value' } }
          )
          .catch((e: unknown) => e)
      })

      it('should throw TransportHeaderReserved', () => {
        expect(error).toBeInstanceOf(TransportHeaderReserved)
      })
    }
  )

  describe('when checking send options with headers the broker does not write', () => {
    let error: unknown

    beforeEach(() => {
      try {
        sut.assertSendable({
          ...outgoing,
          headers: { 'x-tenant': 'acme', 'x-delay': 5 }
        })
      } catch (e) {
        error = e
      }
    })

    it('should accept them', () => {
      expect(error).toBeUndefined()
    })
  })

  describe('when a dry run is provisioned', () => {
    const handledMessages = {
      handledMessageNames: ['handled-message'],
      topicIdentifiers: ['external-topic']
    }
    let plan: ProvisioningPlan

    // A dry run doesn't connect, so no broker is needed
    beforeAll(async () => {
      plan = await new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      }).provision({
        ...handledMessages,
        sendOnly: false,
        messageNames: ['handled-message', 'sent.message'],
        sendsAnyMessage: false,
        dryRun: true
      })
    })

    it('should plan an exchange for each message and external topic', () => {
      const exchanges = plan.resources
        .filter(({ type }) => type === 'rabbitmq-exchange')
        .map(({ name }) => name)
      expect(exchanges).toEqual([
        'orders-retry',
        'orders',
        'handled-message',
        'sent.message',
        'external-topic'
      ])
    })

    it('should plan the service, dead letter and every retry queue', () => {
      const queues = plan.resources
        .filter(({ type }) => type === 'rabbitmq-queue')
        .map(({ name }) => name)
      expect(queues.slice(0, 3)).toEqual([
        'orders',
        'orders-retry',
        'dead-letter'
      ])
      expect(queues).toContain('orders-retry-1ms')
      expect(queues).toContain(`orders-retry-${2 ** 32}ms`)
      expect(queues).toHaveLength(3 + 33)
    })

    it('should plan each queue with the exact arguments it is declared with', () => {
      const queue = (name: string) =>
        plan.resources.find(
          resource =>
            resource.type === 'rabbitmq-queue' && resource.name === name
        )?.properties
      expect(queue('orders')).toEqual({
        durable: true,
        arguments: {
          'x-dead-letter-exchange': 'orders-retry',
          'x-dead-letter-routing-key': 'retry'
        }
      })
      expect(queue('orders-retry')).toEqual({
        durable: true,
        arguments: {
          'x-message-ttl': 1,
          'x-dead-letter-exchange': 'orders',
          'x-dead-letter-routing-key': ''
        }
      })
      expect(queue('dead-letter')).toEqual({ durable: true, arguments: {} })
      expect(queue('orders-retry-8ms')).toEqual({
        durable: true,
        arguments: {
          'x-dead-letter-exchange': 'orders',
          'x-dead-letter-routing-key': ''
        }
      })
    })

    it('should only bind the exchanges of handled messages to the service queue', () => {
      const boundExchanges = plan.resources
        .filter(
          ({ type, properties }) =>
            type === 'rabbitmq-binding' && properties?.queue === 'orders'
        )
        .map(({ properties }) => properties?.exchange)
      expect(boundExchanges).toEqual([
        'orders',
        'handled-message',
        'external-topic'
      ])
    })

    it('should need no configure permission at runtime', () => {
      expect(plan.runtimePermissions).toMatchObject({
        format: 'rabbitmq-permissions',
        document: { configure: '^$' }
      })
    })

    it('should only need write permission on the exchanges it publishes to', () => {
      const { write } = plan.runtimePermissions!.document as { write: string }
      const writable = new RegExp(write)
      expect(writable.test('amq.default')).toEqual(true)
      expect(writable.test('sent.message')).toEqual(true)
      expect(writable.test('sentXmessage')).toEqual(false)
      expect(writable.test('orders-retry')).toEqual(false)
    })

    it('should need read permission on its queues and their exchanges, which RabbitMQ 4.3.1 needs to check them', () => {
      const { read } = plan.runtimePermissions!.document as { read: string }
      const readable = new RegExp(read)
      expect(readable.test('orders')).toEqual(true)
      expect(readable.test('orders-retry')).toEqual(true)
      expect(readable.test('dead-letter')).toEqual(true)
      expect(readable.test('orders-retry-8ms')).toEqual(true)
      expect(readable.test(`orders-retry-${2 ** 32}ms`)).toEqual(true)
      expect(readable.test('orders-retry-8msx')).toEqual(false)
      expect(readable.test('other-service')).toEqual(false)
    })
  })

  describe('when RabbitMQ refuses a check', () => {
    const accessRefused = Object.assign(
      new Error('ACCESS_REFUSED - access to queue refused'),
      { code: 403 }
    )

    /**
     * A transport whose check channels refuse every passive declare
     */
    const refusingTransport = async () => {
      const logger = Mock.ofType<Logger>()
      const sent: string[] = []
      const transport = new RabbitMqTransport(
        withLimits(
          {
            queueName: 'orders',
            connectionString: 'amqp://guest:guest@0.0.0.0'
          },
          { copyRefusedPauseMs: 1 }
        )
      )
      transport.prepare({
        loggerFactory: () => logger.object,
        messageSerializer
      })
      let checks = 0
      const channel = Object.assign(new EventEmitter(), {
        close: async () => undefined,
        prefetch: async () => undefined,
        ack: () => undefined,
        publish: (
          _exchange: string,
          routingKey: string,
          _content: Buffer,
          _options: object,
          confirm: () => void
        ) => {
          sent.push(routingKey)
          setImmediate(confirm)
        },
        checkQueue: async () => {
          checks++
          throw accessRefused
        },
        checkExchange: async () => {
          checks++
          throw accessRefused
        }
      })
      connectTo({
        createChannel: async () => channel,
        createConfirmChannel: async () => channel
      })
      await transport.connect({ concurrency: 1 })
      return { transport, logger, sent, checks: () => checks }
    }

    const received = {
      raw: {
        content: Buffer.from('{}'),
        fields: {},
        properties: { headers: {} }
      }
    } as any

    const initializationOptions = (verifyResources: boolean) => ({
      handledMessageNames: [],
      topicIdentifiers: [],
      sendOnly: false,
      isHandled: () => false,
      verifyResources,
      autoProvision: false
    })

    describe('at startup', () => {
      let error: unknown

      beforeAll(async () => {
        const { transport } = await refusingTransport()
        error = await transport
          .initialize(initializationOptions(true))
          .catch((e: unknown) => e)
      })

      it('should throw RabbitMqResourceCheckRefused naming what it checked', () => {
        expect(error).toBeInstanceOf(RabbitMqResourceCheckRefused)
        expect(error).toMatchObject({ kind: 'exchange', name: 'orders-retry' })
      })
    })

    describe('before a retry queue is first used', () => {
      let refusing: Awaited<ReturnType<typeof refusingTransport>>

      beforeAll(async () => {
        refusing = await refusingTransport()
        await refusing.transport.returnMessage(received, 8)
      })

      it('should retry from the service queue instead, saying which queue it could not check', () => {
        expect(refusing.sent).toEqual(['orders'])
        refusing.logger.verify(
          l =>
            l.error(
              It.is<string>(m => m.includes('The retry queue refused')),
              It.is<any>(
                ({ error }) =>
                  error.kind === 'queue' && error.name === 'orders-retry-8ms'
              )
            ),
          Times.once()
        )
      })
    })

    describe('and resources are not verified', () => {
      let refusing: Awaited<ReturnType<typeof refusingTransport>>

      beforeAll(async () => {
        refusing = await refusingTransport()
        await refusing.transport.initialize(initializationOptions(false))
        await refusing.transport.returnMessage(received, 8)
      })

      it('should check nothing, at startup or before first use', () => {
        expect(refusing.checks()).toEqual(0)
        expect(refusing.sent).toEqual(['orders-retry-8ms'])
      })
    })
  })

  describe('when a dry run is provisioned for a send-only bus', () => {
    let plan: ProvisioningPlan

    beforeAll(async () => {
      plan = await new RabbitMqTransport({
        queueName: '',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      }).provision({
        handledMessageNames: [],
        topicIdentifiers: [],
        sendOnly: true,
        messageNames: ['sent-message'],
        sendsAnyMessage: false,
        dryRun: true
      })
    })

    it('should only plan an exchange for each message', () => {
      expect(plan.resources).toEqual([
        {
          type: 'rabbitmq-exchange',
          name: 'sent-message',
          properties: { type: 'fanout', durable: true }
        }
      ])
    })

    it('should only need write permission on those exchanges', () => {
      expect(plan.runtimePermissions?.document).toEqual({
        configure: '^$',
        write: '^(amq\\.default|sent-message)$',
        read: '^$'
      })
    })
  })

  describe('when a dry run is provisioned for a scheduler', () => {
    let plan: ProvisioningPlan

    beforeAll(async () => {
      plan = await new RabbitMqTransport({
        queueName: '',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      }).provision({
        handledMessageNames: [],
        topicIdentifiers: [],
        sendOnly: true,
        messageNames: [],
        sendsAnyMessage: true,
        dryRun: true
      })
    })

    it('should need write permission on every exchange, since it sends any stored message', () => {
      expect(plan.runtimePermissions?.document).toMatchObject({
        configure: '^$',
        write: '.*'
      })
    })
  })

  describe('when consuming', () => {
    /**
     * A channel whose consume, cancel and queue checks wait until the test resolves them
     */
    class FakeChannel extends EventEmitter {
      readonly consumers: {
        tag: string
        deliver: (message: ConsumeMessage | null) => void
      }[] = []
      readonly cancelledTags: string[] = []
      readonly nacked: string[] = []
      cancelReply: Promise<void> = Promise.resolve()
      consumeReply: Promise<void> = Promise.resolve()
      checkReply: Promise<void> = Promise.resolve()

      prefetch = async () => undefined
      checkQueue = async () => this.checkReply
      consume = async (
        _queue: string,
        deliver: (message: ConsumeMessage | null) => void,
        { consumerTag }: { consumerTag: string }
      ) => {
        this.consumers.push({ tag: consumerTag, deliver })
        await this.consumeReply
      }
      cancel = async (tag: string) => {
        this.cancelledTags.push(tag)
        await this.cancelReply
      }
      nack = (message: ConsumeMessage, _allUpTo: boolean, requeue: boolean) => {
        if (requeue) {
          this.nacked.push(message.content.toString())
        }
      }
      ack: (message: unknown) => void = () => undefined
      publish: (
        exchange: string,
        routingKey: string,
        content: Buffer,
        options: object,
        confirm: (error?: Error) => void
      ) => void = () => undefined
      isClosed = false
      close = async () => {
        this.isClosed = true
        this.emit('close')
      }

      deliver(consumerIndex: number, content: string): void {
        const { tag, deliver } = this.consumers[consumerIndex]
        deliver({
          content: Buffer.from(content),
          fields: { consumerTag: tag },
          properties: { headers: {} }
        } as any as ConsumeMessage)
      }

      cancelledByBroker(consumerIndex: number): void {
        this.consumers[consumerIndex].deliver(null)
      }
    }

    /**
     * A channel the queue is missing on, once `reply` resolves
     */
    const missingQueueChannel = (reply: Promise<void> = Promise.resolve()) => {
      const checkChannel = new FakeChannel()
      checkChannel.checkQueue = async () => {
        await reply
        throw Object.assign(new Error('NOT_FOUND'), { code: 404 })
      }
      return checkChannel
    }

    const deferred = () => {
      let resolve: () => void = () => undefined
      const promise = new Promise<void>(r => (resolve = r))
      return { promise, resolve }
    }

    /**
     * Lets everything that isn't waiting on a timer or a deferred reply finish
     */
    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve))
      }
    }

    /**
     * A transport that opens fake channels: the first to consume on, then those given
     */
    const startedTransport = async (
      nextChannels: FakeChannel[] = [],
      connectionRecovery: RabbitMqConnectionRecoveryConfiguration = {}
    ) => {
      const channel = new FakeChannel()
      const logger = Mock.ofType<Logger>()
      const sut = new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0',
        connectionRecovery
      })
      sut.prepare({
        loggerFactory: () => logger.object,
        messageSerializer
      })
      // The second is the one start() checks the queue on
      const channels = [channel, new FakeChannel(), ...nextChannels]
      const opened: FakeChannel[] = []
      const connection = connectTo({
        createChannel: async () => {
          const next = channels.shift() ?? new FakeChannel()
          opened.push(next)
          return next
        },
        createConfirmChannel: async () => new FakeChannel()
      })
      await sut.connect({ concurrency: 1 })
      await sut.start()
      return {
        sut,
        connection,
        channel,
        logger,
        /**
         * The channels that were consumed on, in order
         */
        consumedOn: () => opened.filter(({ consumers }) => consumers.length)
      }
    }

    describe('and the channel for sends cannot be opened', () => {
      let attempts: number
      let error: unknown

      beforeAll(async () => {
        const { sut, connection } = await startedTransport([], {
          initialDelay: 1,
          maxRetries: 2
        })
        attempts = 0
        connection.createConfirmChannel = async () => {
          attempts++
          throw new Error('No channels left to allocate')
        }
        error = await sut
          .sendToAddress('billing', new TestCommand('unsent'))
          .catch((e: unknown) => e)
      })

      it('should reject the send once it has tried again as often as it may', () => {
        expect(attempts).toEqual(3)
        expect(error).toBeInstanceOf(RabbitMqConnectionRecoveryFailed)
      })
    })

    describe('and it is stopped while it waits to copy a refused message again', () => {
      const queues: string[] = []
      let sut: RabbitMqTransport
      let settled: Promise<unknown>

      beforeAll(async () => {
        const started = await startedTransport()
        sut = started.sut
        const refused = deferred()
        const confirmChannel = new FakeChannel()
        confirmChannel.publish = (_exchange, queue, _content, _, confirm) => {
          queues.push(queue)
          const isFirst = queues.length === 1
          setImmediate(() => {
            confirm(isFirst ? new Error('Refused') : undefined)
            refused.resolve()
          })
        }
        started.connection.createConfirmChannel = async () => confirmChannel
        started.channel.ack = message => acked.push(message)
        started.channel.deliver(0, '{}')
        const message = await sut.readNextMessage()
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        settled = sut.returnMessage(message!, 1)
        await refused.promise
        await settle()
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      const acked: unknown[] = []

      it('should copy it straight away, then ack it', async () => {
        expect(queues).toEqual(['orders-retry-1ms'])
        await sut.stop()
        await settled
        expect(queues).toEqual(['orders-retry-1ms', 'orders'])
        expect(acked).toHaveLength(1)
      })
    })

    describe('and the channel is lost while the consumer is being restored', () => {
      const checkChannel = new FakeChannel()
      let channel: FakeChannel
      let consumedOn: () => FakeChannel[]
      let sut: RabbitMqTransport

      beforeAll(async () => {
        const check = deferred()
        checkChannel.checkReply = check.promise
        ;({ sut, channel, consumedOn } = await startedTransport([checkChannel]))
        channel.cancelledByBroker(0)
        await settle()
        channel.emit('close')
        await settle()
        check.resolve()
        await settle()
      })

      afterAll(async () => sut.dispose())

      it('should only consume once more, on another channel', () => {
        expect(channel.consumers).toHaveLength(1)
        expect(consumedOn()).toHaveLength(2)
        expect(consumedOn()[1].consumers).toHaveLength(1)
      })

      it('should cancel that consumer when stopped', async () => {
        await sut.stop()
        const [, current] = consumedOn()
        expect(current.cancelledTags).toEqual([current.consumers[0].tag])
      })
    })

    describe('and it is stopped while the consumer is being restored', () => {
      let channel: FakeChannel

      beforeAll(async () => {
        const checkChannel = new FakeChannel()
        const check = deferred()
        checkChannel.checkReply = check.promise
        const started = await startedTransport([checkChannel])
        channel = started.channel
        channel.cancelledByBroker(0)
        await settle()
        await started.sut.stop()
        check.resolve()
        await settle()
      })

      it('should not consume again', () => {
        expect(channel.consumers).toHaveLength(1)
      })
    })

    describe('and it is stopped while a new channel starts consuming', () => {
      const newChannel = new FakeChannel()

      beforeAll(async () => {
        const consume = deferred()
        newChannel.consumeReply = consume.promise
        const { sut, channel } = await startedTransport([
          new FakeChannel(),
          new FakeChannel(),
          newChannel
        ])
        channel.emit('close')
        await settle()
        await sut.stop()
        consume.resolve()
        await settle()
      })

      it('should cancel the consumer on the new channel', () => {
        expect(newChannel.cancelledTags).toHaveLength(1)
        expect(newChannel.cancelledTags).toEqual([newChannel.consumers[0].tag])
      })
    })

    describe('and the broker cancels the consumer before a new channel is ready', () => {
      const newChannel = new FakeChannel()
      let consumedOn: () => FakeChannel[]
      let sut: RabbitMqTransport

      beforeAll(async () => {
        const consume = deferred()
        newChannel.consumeReply = consume.promise
        const started = await startedTransport([
          new FakeChannel(),
          new FakeChannel(),
          newChannel
        ])
        ;({ sut, consumedOn } = started)
        started.channel.emit('close')
        await settle()
        newChannel.cancelledByBroker(0)
        consume.resolve()
        await settle()
      })

      afterAll(async () => sut.dispose())

      it('should consume again, on another channel', () => {
        expect(consumedOn()).toHaveLength(3)
        expect(consumedOn()[1]).toBe(newChannel)
      })

      it('should close the one it was cancelled on', () => {
        expect(newChannel.isClosed).toEqual(true)
      })
    })

    describe('and the broker cancels the consumer while a message is being handled', () => {
      let channel: FakeChannel
      let current: FakeChannel
      let sut: RabbitMqTransport
      let wasClosedWhileHandling: boolean

      beforeAll(async () => {
        const started = await startedTransport()
        ;({ sut, channel } = started)
        channel.deliver(0, '{}')
        const message = await sut.readNextMessage()
        channel.cancelledByBroker(0)
        await settle()
        current = started.consumedOn()[1]
        wasClosedWhileHandling = channel.isClosed
        await sut.deleteMessage(message!)
        await settle()
      })

      afterAll(async () => sut.dispose())

      it('should consume on another channel', () => {
        expect(current.consumers).toHaveLength(1)
        expect(current.isClosed).toEqual(false)
      })

      it('should only close the channel once the message is settled on it', () => {
        expect(wasClosedWhileHandling).toEqual(false)
        expect(channel.isClosed).toEqual(true)
      })
    })

    describe('and the queue stays missing for two minutes', () => {
      let logger: IMock<Logger>

      beforeAll(async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        const started = await startedTransport(
          Array.from({ length: 2_000 }, () => missingQueueChannel()),
          { maxDelay: 200 }
        )
        logger = started.logger
        started.channel.cancelledByBroker(0)
        await settle()
        for (let elapsed = 0; elapsed < 125_000; elapsed += 200) {
          await jest.advanceTimersByTimeAsync(200)
        }
        await started.sut.dispose()
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      it('should log an error once a minute', () => {
        logger.verify(
          l =>
            l.error(
              It.is<string>(m => m.includes('no messages are being received')),
              It.isAny()
            ),
          Times.exactly(3)
        )
      })
    })

    describe('and the queue is missing when the channel is reopened', () => {
      const reopenedChannel = new FakeChannel()
      let logger: IMock<Logger>
      let sut: RabbitMqTransport

      beforeAll(async () => {
        const started = await startedTransport(
          [reopenedChannel, missingQueueChannel()],
          { maxRetries: 0 }
        )
        ;({ sut, logger } = started)
        started.channel.emit('close')
        await settle()
      })

      afterAll(async () => sut.dispose())

      it('should log an error naming the queue', () => {
        logger.verify(
          l =>
            l.error(
              It.is<string>(m => m.includes('no messages are being received')),
              It.isObjectWith({ queueName: 'orders' })
            ),
          Times.once()
        )
      })

      it('should keep the channel open without consuming on it', () => {
        expect(reopenedChannel.isClosed).toEqual(false)
        expect(reopenedChannel.consumers).toHaveLength(0)
      })
    })

    describe('and the broker keeps closing the channel instead of accepting the consumer', () => {
      let attempts = 0

      beforeAll(async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        const { sut, channel, connection } = await startedTransport([], {
          initialDelay: 100
        })
        connection.createChannel = async () => {
          const refusingChannel = new FakeChannel()
          refusingChannel.consume = async () => {
            attempts++
            refusingChannel.emit('close')
            throw Object.assign(new Error('ACCESS_REFUSED'), { code: 403 })
          }
          return refusingChannel
        }
        channel.emit('close')
        await settle()
        for (let elapsed = 0; elapsed < 1_000; elapsed += 50) {
          await jest.advanceTimersByTimeAsync(50)
          await settle()
        }
        await sut.dispose()
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      it('should wait for longer after each attempt', () => {
        // After 0, 100, 300 and 700 ms
        expect(attempts).toEqual(4)
      })
    })

    describe('and it is started again before it has finished stopping', () => {
      let channel: FakeChannel

      beforeAll(async () => {
        const cancel = deferred()
        const started = await startedTransport()
        channel = started.channel
        channel.cancelReply = cancel.promise
        channel.deliver(0, 'before')
        const stopped = started.sut.stop()
        await started.sut.start()
        channel.deliver(1, 'after')
        cancel.resolve()
        await stopped
      })

      it('should consume with a new consumer', () => {
        expect(channel.consumers).toHaveLength(2)
        expect(channel.cancelledTags).toEqual([channel.consumers[0].tag])
      })

      it('should only return the messages of the cancelled consumer', () => {
        expect(channel.nacked).toEqual(['before'])
      })
    })

    describe('and the broker does not confirm the cancel while it is being stopped', () => {
      const cancel = deferred()
      let channel: FakeChannel
      let logger: IMock<Logger>

      beforeAll(async () => {
        const started = await startedTransport()
        ;({ channel, logger } = started)
        channel.cancelReply = cancel.promise
        channel.deliver(0, 'unread')
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        const stopped = started.sut.stop()
        await jest.advanceTimersByTimeAsync(5_000)
        await stopped
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      it('should stop waiting and warn', () => {
        logger.verify(
          l =>
            l.warn(
              It.is<string>(m => m.includes('did not confirm')),
              It.isObjectWith({ queueName: 'orders' })
            ),
          Times.once()
        )
      })

      it('should return the unread messages once the broker confirms it', async () => {
        cancel.resolve()
        await settle()
        expect(channel.nacked).toEqual(['unread'])
      })
    })

    describe('and the channel is lost while start() checks a missing queue', () => {
      describe('and the broker then cancels the consumer of the reopened channel', () => {
        const consumingChannel = new FakeChannel()
        let consumedOn: () => FakeChannel[]

        beforeAll(async () => {
          const check = deferred()
          const started = await startedTransport([
            missingQueueChannel(check.promise),
            new FakeChannel(),
            // Finds the queue
            new FakeChannel(),
            consumingChannel,
            missingQueueChannel()
          ])
          const { sut, channel } = started
          consumedOn = started.consumedOn
          await sut.stop()
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
          const restarted = sut.start()
          await settle()
          channel.emit('close')
          await settle()
          consumingChannel.cancelledByBroker(0)
          await settle()
          check.resolve()
          await restarted
          await jest.advanceTimersByTimeAsync(1_000)
          await settle()
          await sut.dispose()
        })

        afterAll(() => {
          jest.useRealTimers()
        })

        it('should consume again once the queue exists', () => {
          expect(consumedOn()).toHaveLength(3)
        })
      })

      describe('and the channel cannot be reopened at first', () => {
        let consumedOn: () => FakeChannel[]

        beforeAll(async () => {
          const check = deferred()
          const failedChannel = new FakeChannel()
          failedChannel.prefetch = async () => {
            throw new Error('Channel ended')
          }
          const started = await startedTransport([
            missingQueueChannel(check.promise),
            failedChannel,
            // Opened by the check, after it finds the queue missing
            new FakeChannel(),
            // Finds the queue, while the channel is still being reopened
            new FakeChannel()
          ])
          const { sut, channel } = started
          consumedOn = started.consumedOn
          await sut.stop()
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
          const restarted = sut.start()
          await settle()
          channel.emit('close')
          await settle()
          check.resolve()
          await restarted
          await jest.advanceTimersByTimeAsync(1_000)
          await settle()
          await sut.dispose()
        })

        afterAll(() => {
          jest.useRealTimers()
        })

        it('should consume once the channel is reopened', () => {
          expect(consumedOn()).toHaveLength(2)
        })
      })
    })

    describe('and it is restarted twice while the queue is missing', () => {
      let attempts: number
      let channel: FakeChannel

      beforeAll(async () => {
        // Every channel after the first finds the queue missing until it's back
        const started = await startedTransport(
          Array.from({ length: 200 }, () => missingQueueChannel()),
          { initialDelay: 1_000 }
        )
        channel = started.channel
        attempts = 0
        started.logger
          .setup(l =>
            l.debug(
              It.is<string>(m => m.includes('no messages are being received')),
              It.isAny()
            )
          )
          .callback(() => attempts++)
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        for (let restart = 0; restart < 2; restart++) {
          await started.sut.stop()
          await started.sut.start()
          await settle()
        }
        attempts = 0
        await jest.advanceTimersByTimeAsync(1_000)
        await settle()
        await started.sut.dispose()
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      it('should not consume from the missing queue', () => {
        expect(channel.consumers).toHaveLength(1)
      })

      it('should only have one recovery in progress', () => {
        expect(attempts).toEqual(1)
      })
    })

    describe('and the broker cancels the consumer while it is being stopped', () => {
      let channel: FakeChannel

      beforeAll(async () => {
        const started = await startedTransport()
        channel = started.channel
        const stopped = started.sut.stop()
        channel.cancelledByBroker(0)
        await stopped
        await settle()
      })

      it('should not consume again', () => {
        expect(channel.consumers).toHaveLength(1)
      })
    })

    describe('and the broker cancels the consumer when recovery is disabled', () => {
      let channel: FakeChannel
      let logger: IMock<Logger>
      let sut: RabbitMqTransport

      beforeAll(async () => {
        ;({ sut, channel, logger } = await startedTransport([], {
          enabled: false
        }))
        channel.cancelledByBroker(0)
        await settle()
      })

      it('should log an error that no more messages are received', () => {
        logger.verify(
          l =>
            l.error(
              It.is<string>(m =>
                m.includes('No more messages will be received')
              ),
              It.isObjectWith({ queueName: 'orders' })
            ),
          Times.once()
        )
      })

      it('should consume again once restarted', async () => {
        await sut.stop()
        await sut.start()
        expect(channel.consumers).toHaveLength(2)
      })
    })

    describe('and the queue is missing for more attempts than maxRetries', () => {
      let consumedOn: () => FakeChannel[]

      beforeAll(async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        const started = await startedTransport(
          // Each check that finds it missing opens another channel
          [
            missingQueueChannel(),
            new FakeChannel(),
            missingQueueChannel(),
            new FakeChannel()
          ],
          { initialDelay: 100, maxRetries: 0 }
        )
        consumedOn = started.consumedOn
        started.channel.cancelledByBroker(0)
        await settle()
        await jest.advanceTimersByTimeAsync(100)
        await settle()
        await jest.advanceTimersByTimeAsync(200)
        await settle()
        await started.sut.dispose()
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      it('should consume once the queue exists', () => {
        expect(consumedOn()).toHaveLength(2)
      })
    })
  })

  describe('when RabbitMQ cannot find a queue of the topology as it is declared again', () => {
    /**
     * A channel on which declaring a queue fails while the node that has it is down
     */
    class ClusterChannel extends EventEmitter {
      constructor(
        private readonly cluster: { isNodeDown: boolean; sent: string[] }
      ) {
        super()
      }
      prefetch = async () => undefined
      assertExchange = async () => undefined
      bindQueue = async () => undefined
      close = async () => undefined
      assertQueue = async () => {
        if (this.cluster.isNodeDown) {
          throw Object.assign(new Error('NOT_FOUND - home node is down'), {
            code: 404
          })
        }
      }
      publish = (
        exchange: string,
        routingKey: string,
        _content: Buffer,
        _options: object,
        confirm: () => void
      ) => {
        this.cluster.sent.push(exchange || routingKey)
        setImmediate(confirm)
      }
    }

    const cluster = { isNodeDown: false, sent: [] as string[] }
    let logger: IMock<Logger>
    let sut: RabbitMqTransport
    let settled: string[]
    let stored: Promise<unknown>
    let sentWhileDown: string[]
    let settledWhileDown: string[]

    beforeAll(async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
      logger = Mock.ofType<Logger>()
      sut = new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0',
        connectionRecovery: { maxDelay: 1_000 }
      })
      sut.prepare({
        loggerFactory: () => logger.object,
        messageSerializer
      })
      const open = async () => new ClusterChannel(cluster)
      connectTo({ createChannel: open, createConfirmChannel: open })
      await sut.connect({ concurrency: 1 })
      await sut.provision({
        handledMessageNames: [TestCommand.NAME],
        topicIdentifiers: [],
        sendOnly: false,
        messageNames: ['not-handled'],
        sendsAnyMessage: false,
        dryRun: false
      })
      cluster.isNodeDown = true
      settled = []
      const track = (name: string, send: Promise<void>) =>
        send.then(() => settled.push(name))
      void track('handled', sut.send(new TestCommand('waits')))
      void track('own queue', sut.sendToAddress('orders', new TestCommand('')))
      void track(
        'other queue',
        sut.sendToAddress('billing', new TestCommand(''))
      )
      void track(
        'not handled',
        sut.send({ $name: 'not-handled', $version: 0 } as any)
      )
      stored = sut
        .send(new TestCommand('stored'), undefined, { timeoutMs: 10_000 })
        .catch((e: unknown) => e)
      await jest.advanceTimersByTimeAsync(130_000)
      sentWhileDown = [...cluster.sent]
      settledWhileDown = [...settled]
      cluster.isNodeDown = false
      await jest.advanceTimersByTimeAsync(1_000)
      await new Promise(resolve => setImmediate(resolve))
    })

    afterAll(async () => {
      jest.useRealTimers()
      await sut.dispose()
    })

    it('should send what does not need the queue', () => {
      expect(sentWhileDown.sort()).toEqual(['billing', 'not-handled'])
      expect(settledWhileDown.sort()).toEqual(['not handled', 'other queue'])
    })

    it('should reject a stored message when its time is up, since the bus sends it again', async () => {
      expect(await stored).toMatchObject({ reason: 'timed-out' })
    })

    it('should send the messages it handles once the queue is back', () => {
      expect(cluster.sent.slice(2).sort()).toEqual([TestCommand.NAME, 'orders'])
      expect(settled).toHaveLength(4)
    })

    it('should log an error once a minute, with how many wait', () => {
      logger.verify(
        l =>
          l.error(
            It.is<string>(m => m.includes('wait to be sent')),
            It.isObjectWith({ queueName: 'orders' })
          ),
        Times.exactly(3)
      )
      logger.verify(
        l => l.error(It.isAnyString(), It.isObjectWith({ waiting: 2 })),
        Times.exactly(2)
      )
    })
  })

  describe('when it stops while a queue of the topology cannot be found', () => {
    const queueNotFound = () =>
      Object.assign(new Error("NOT_FOUND - no queue 'orders' in vhost '/'"), {
        code: 404
      })

    /**
     * A channel to a broker that can't find the service queue once `isNodeDown` is set, and refuses what's sent to the
     * queues in `refuses`
     */
    class StoppingChannel extends EventEmitter {
      constructor(
        private readonly broker: {
          isNodeDown: boolean
          refuses: string[]
          sent: { queue: string; headers: Record<string, unknown> }[]
          settled: string[]
          consumerTag?: string
          deliver?: (message: ConsumeMessage | null) => void
        }
      ) {
        super()
      }
      prefetch = async () => undefined
      assertExchange = async () => undefined
      bindQueue = async () => undefined
      close = async () => undefined
      cancel = async () => undefined
      checkQueue = async () => undefined
      assertQueue = async (queue: string) => {
        if (this.broker.isNodeDown && queue === 'orders') {
          throw queueNotFound()
        }
      }
      consume = async (
        _queue: string,
        deliver: (message: ConsumeMessage | null) => void,
        { consumerTag }: { consumerTag: string }
      ) => {
        this.broker.consumerTag = consumerTag
        this.broker.deliver = deliver
      }
      publish = (
        exchange: string,
        routingKey: string,
        _content: Buffer,
        { headers }: { headers: Record<string, unknown> },
        confirm: (error?: Error) => void
      ) => {
        const queue = exchange || routingKey
        const isRefused = this.broker.refuses.includes(queue)
        if (!isRefused) {
          this.broker.sent.push({ queue, headers })
        }
        setImmediate(() => confirm(isRefused ? new Error('nack') : undefined))
      }
      ack = () => this.broker.settled.push('ack')
      nack = () => this.broker.settled.push('nack')
    }

    /**
     * Receives a message, then loses the consumer to a queue that can't be found, unless `isConsuming`
     */
    const startStopping = async ({
      refuses = [] as string[],
      isConsuming = false,
      headers = {} as Record<string, unknown>
    } = {}) => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
      const broker: ConstructorParameters<typeof StoppingChannel>[0] = {
        isNodeDown: false,
        refuses,
        sent: [],
        settled: []
      }
      const sut = new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0',
        connectionRecovery: { maxDelay: 1_000 }
      })
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      const open = async () => new StoppingChannel(broker)
      connectTo({ createChannel: open, createConfirmChannel: open })
      await sut.connect({ concurrency: 1 })
      await sut.provision({
        handledMessageNames: [TestCommand.NAME],
        topicIdentifiers: [],
        sendOnly: false,
        messageNames: [],
        sendsAnyMessage: false,
        dryRun: false
      })
      await sut.start()
      broker.deliver!({
        content: Buffer.from('{}'),
        fields: { consumerTag: broker.consumerTag },
        properties: { headers, messageId: 'received' }
      } as any as ConsumeMessage)
      broker.isNodeDown = true
      if (isConsuming) {
        // Opens the channel for sends, which declares the topology first
        await sut.sendToAddress('billing', new TestCommand('sent'))
        broker.sent = []
      } else {
        broker.deliver!(null)
      }
      await jest.advanceTimersByTimeAsync(1_000)
      return { sut, broker }
    }

    const immediates = async () => {
      for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setImmediate(resolve))
      }
    }

    const passStopDeadline = async () => {
      await jest.advanceTimersByTimeAsync(5_000)
      await immediates()
    }

    const queuesOf = ({ sent }: { sent: { queue: string }[] }) =>
      sent.map(({ queue }) => queue)

    afterEach(() => {
      jest.useRealTimers()
    })

    describe('and a handler waits for a send of a message it handles', () => {
      let broker: Awaited<ReturnType<typeof startStopping>>['broker']
      let sut: RabbitMqTransport
      let waiting: unknown
      let isSettledBefore: boolean
      let handling: Awaited<ReturnType<RabbitMqTransport['readNextMessage']>>

      beforeEach(async () => {
        ;({ sut, broker } = await startStopping())
        handling = await sut.readNextMessage()
        let isSettled = false
        const sent = sut
          .send(new TestCommand('waits'))
          .catch((e: unknown) => e)
          .finally(() => (isSettled = true))
        await sut.stop()
        await jest.advanceTimersByTimeAsync(4_900)
        isSettledBefore = isSettled
        await passStopDeadline()
        waiting = await Promise.race([sent, Promise.resolve('still waiting')])
      })

      it('should reject it at the stop deadline, as it was not sent', () => {
        expect(isSettledBefore).toEqual(false)
        expect(waiting).toBeInstanceOf(RabbitMqTopologyRefused)
        expect(waiting).toMatchObject({
          queueName: 'orders',
          mayArrive: false,
          hasStopped: true
        })
        expect((waiting as Error).message).toContain('The bus stopped')
        expect((waiting as Error).message).toContain("no queue 'orders'")
        expect(broker.sent).toHaveLength(0)
      })

      it('should reject one that is sent later straight away', async () => {
        const later = sut
          .send(new TestCommand('later'))
          .catch((e: unknown) => e)
        await immediates()
        expect(
          await Promise.race([later, Promise.resolve('still waiting')])
        ).toBeInstanceOf(RabbitMqTopologyRefused)
      })

      it('should dead-letter the message being handled when it then fails', async () => {
        await sut.returnMessage(handling!, 10)
        expect(queuesOf(broker)).toEqual(['dead-letter'])
        expect(broker.settled).toEqual(['ack'])
      })

      it('should wait again once it is started', async () => {
        await sut.start()
        const sent = sut.send(new TestCommand('waits')).catch((e: unknown) => e)
        await passStopDeadline()
        expect(
          await Promise.race([sent, Promise.resolve('still waiting')])
        ).toEqual('still waiting')
        await sut.stop()
      })
    })

    describe('and a retry waits', () => {
      const retryWhileStopping = async (
        options: Parameters<typeof startStopping>[0]
      ) => {
        const { sut, broker } = await startStopping(options)
        const message = await sut.readNextMessage()
        const returned = sut.returnMessage(message!, 10)
        await immediates()
        await sut.stop()
        await passStopDeadline()
        await returned
        return broker
      }

      it('should dead-letter the message, then ack it', async () => {
        const broker = await retryWhileStopping({})
        expect(queuesOf(broker)).toEqual(['dead-letter'])
        expect(broker.settled).toEqual(['ack'])
      })

      it('should keep it in a retry queue for a week if the dead letter queue refuses it', async () => {
        const broker = await retryWhileStopping({ refuses: ['dead-letter'] })
        expect(queuesOf(broker)).toEqual(['orders-retry-1073741824ms'])
        expect(broker.sent[0].headers).toHaveProperty('deadLetterPending')
        expect(broker.settled).toEqual(['ack'])
      })
    })

    describe('and a retry is made while it was still consuming', () => {
      it('should retry the message as usual', async () => {
        const { sut, broker } = await startStopping({ isConsuming: true })
        const message = await sut.readNextMessage()
        await sut.stop()
        const returned = sut.returnMessage(message!, 10)
        await immediates()
        expect(queuesOf(broker)).toEqual(['orders-retry-16ms'])
        await returned
        await passStopDeadline()
      })
    })

    describe('and a received message was not read', () => {
      it('should dead-letter it before it disconnects', async () => {
        const { sut, broker } = await startStopping()
        await sut.stop()
        const disconnected = sut.dispose()
        await passStopDeadline()
        await disconnected
        expect(queuesOf(broker)).toEqual(['dead-letter'])
        expect(broker.settled).toEqual(['ack'])
      })

      it('should return it to the queue if it was still consuming', async () => {
        const { sut, broker } = await startStopping({ isConsuming: true })
        await sut.stop()
        expect(broker.settled).toEqual(['nack'])
        expect(broker.sent).toHaveLength(0)
        await sut.dispose()
      })
    })
  })

  describe('when waiting dead letters keep being refused', () => {
    let logger: IMock<Logger>

    beforeAll(async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
      logger = Mock.ofType<Logger>()
      let deliver: (message: ConsumeMessage) => void = () => undefined
      const open = async () =>
        Object.assign(new EventEmitter(), {
          prefetch: async () => undefined,
          checkQueue: async () => undefined,
          close: async () => undefined,
          ack: () => undefined,
          consume: async (_queue: string, consume: typeof deliver) => {
            deliver = consume
          },
          publish: (
            _exchange: string,
            queue: string,
            _content: Buffer,
            _options: object,
            confirm: (error?: Error) => void
          ) =>
            setImmediate(() =>
              confirm(queue === 'dead-letter' ? new Error('nack') : undefined)
            )
        })
      connectTo({ createChannel: open, createConfirmChannel: open })
      const transport = new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      })
      transport.prepare({
        loggerFactory: () => logger.object,
        messageSerializer
      })
      await transport.connect({ concurrency: 1 })
      await transport.start()
      const read = transport.readNextMessage()
      const failure = createMessageFailure(new Error('Failed'), {
        failedAttempts: 1,
        endpoint: 'orders',
        messageId: undefined
      })
      // One every 10 s, for 2 minutes
      for (let i = 0; i <= 12; i++) {
        deliver({
          content: Buffer.from('{}'),
          fields: {},
          properties: {
            headers: {
              deadLetterPending: failure.failedAt,
              'bus-failure': JSON.stringify(failure)
            }
          }
        } as any as ConsumeMessage)
        for (let j = 0; j < 20; j++) {
          await new Promise(resolve => setImmediate(resolve))
        }
        await jest.advanceTimersByTimeAsync(10_000)
      }
      await transport.stop()
      await read
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it.each([
      [1, Times.once()],
      [6, Times.exactly(2)]
    ])(
      'should log an error once a minute, with the number refused since: %d',
      (refusedSinceLastLogged, times) => {
        logger.verify(
          l =>
            l.error(
              It.isAnyString(),
              It.isObjectWith({ refusedSinceLastLogged })
            ),
          times
        )
      }
    )
  })

  describe('when pruning', () => {
    /**
     * A transport whose management API client is a mock
     */
    class ManagedRabbitMqTransport extends RabbitMqTransport {
      constructor(
        configuration: RabbitMqTransportConfiguration,
        private readonly management: RabbitMqManagementClient
      ) {
        super(configuration)
      }

      protected createManagementClient(): RabbitMqManagementClient {
        return this.management
      }
    }

    const handledMessages = {
      handledMessageNames: ['handled-message'],
      topicIdentifiers: ['external-topic']
    }
    const binding = (
      source: string,
      overrides: Partial<RabbitMqManagementBinding> = {}
    ): RabbitMqManagementBinding => ({
      source,
      destination: 'orders',
      destination_type: 'queue',
      routing_key: '',
      arguments: {},
      ...overrides
    })
    const queueBindings = [
      binding(''),
      binding('orders'),
      binding('handled-message'),
      binding('external-topic'),
      binding('removed-message'),
      binding('removed-external-topic'),
      binding('keyed-message', { routing_key: 'orders' }),
      binding('header-message', { arguments: { 'x-match': 'all' } }),
      binding('someone-elses-topic-exchange')
    ]
    const exchangeTypes: Record<string, string> = {
      'handled-message': 'fanout',
      'external-topic': 'fanout',
      'removed-message': 'fanout',
      'removed-external-topic': 'fanout',
      'someone-elses-topic-exchange': 'topic'
    }

    /**
     * A connection whose channels unbind, except from the exchanges given, where the broker refuses and closes the
     * channel, which then refuses anything else
     */
    const fakeConnection = (refusedExchanges: string[] = []) => {
      const unbound: string[] = []
      let channels = 0
      const connection = {
        createChannel: async () => {
          channels++
          let closed = false
          return {
            on: () => undefined,
            unbindQueue: async (_: string, exchange: string) => {
              if (closed) {
                throw new Error('Channel closed')
              }
              if (refusedExchanges.includes(exchange)) {
                closed = true
                throw new Error(
                  `Operation failed: QueueUnbind; 403 (ACCESS-REFUSED)`
                )
              }
              unbound.push(exchange)
            },
            close: async () => undefined
          }
        }
      }
      return { connection, unbound, channelCount: () => channels }
    }

    const pruneTransport = async (
      configuration: Partial<RabbitMqTransportConfiguration>,
      options: Partial<TransportPruneOptions> = {},
      connection?: { createChannel: () => Promise<object> },
      bindings: RabbitMqManagementBinding[] | null = queueBindings
    ) => {
      const management = Mock.ofType<RabbitMqManagementClient>()
      management
        .setup(m => m.getQueueBindings(It.isAny()))
        .returns(async () => bindings ?? undefined)
      management
        .setup(m => m.getExchange(It.isAny()))
        .returns(async (name: string) =>
          exchangeTypes[name] ? { name, type: exchangeTypes[name] } : undefined
        )
      const sut = new ManagedRabbitMqTransport(
        {
          queueName: 'orders',
          connectionString: 'amqp://guest:guest@0.0.0.0',
          managementUrl: 'http://127.0.0.1:15672',
          ...configuration
        },
        management.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      if (connection) {
        connectTo({
          ...connection,
          createChannel: async () => ({
            prefetch: async () => undefined,
            ...(await connection.createChannel())
          })
        })
        await sut.connect({ concurrency: 1 })
      }
      const result = await sut
        .prune({
          ...handledMessages,
          messageNames: ['handled-message', 'sent-message'],
          apply: false,
          keep: [],
          allowMissing: false,
          ...options
        })
        .then(
          plan => ({ plan, error: undefined }),
          (error: unknown) => ({ plan: undefined, error })
        )
      return { management, ...result }
    }

    describe('without apply', () => {
      let plan: PruningPlan | undefined
      let management: IMock<RabbitMqManagementClient>

      beforeAll(async () => {
        ;({ plan, management } = await pruneTransport({}))
      })

      it("should list the queue's bindings from fanout exchanges it no longer handles", () => {
        expect(plan).toEqual({
          adapter: 'RabbitMqTransport',
          resources: [
            {
              type: 'rabbitmq-binding',
              name: 'removed-message -> orders',
              properties: {
                exchange: 'removed-message',
                queue: 'orders',
                routingKey: ''
              }
            },
            {
              type: 'rabbitmq-binding',
              name: 'removed-external-topic -> orders',
              properties: {
                exchange: 'removed-external-topic',
                queue: 'orders',
                routingKey: ''
              }
            }
          ],
          removed: [],
          failed: [],
          notFound: []
        })
      })

      it('should only look up exchanges that bind like the bus does', () => {
        management.verify(m => m.getExchange(''), Times.never())
        management.verify(m => m.getExchange('orders'), Times.never())
        management.verify(m => m.getExchange('keyed-message'), Times.never())
        management.verify(m => m.getExchange('header-message'), Times.never())
        management.verify(m => m.getExchange('handled-message'), Times.never())
      })
    })

    describe('with apply', () => {
      let plan: PruningPlan | undefined
      let unbound: string[]

      beforeAll(async () => {
        const fake = fakeConnection()
        unbound = fake.unbound
        ;({ plan } = await pruneTransport({}, { apply: true }, fake.connection))
      })

      it('should unbind each binding it found', () => {
        expect(unbound).toEqual(['removed-message', 'removed-external-topic'])
        expect(plan?.removed).toEqual(plan?.resources)
        expect(plan?.failed).toEqual([])
      })
    })

    describe('with apply and what was approved', () => {
      let plan: PruningPlan | undefined
      let unbound: string[]
      const approvedGone = {
        type: 'rabbitmq-binding',
        name: 'already-unbound -> orders',
        properties: {
          exchange: 'already-unbound',
          queue: 'orders',
          routingKey: ''
        }
      }

      beforeAll(async () => {
        const fake = fakeConnection()
        unbound = fake.unbound
        ;({ plan } = await pruneTransport(
          {},
          {
            apply: true,
            only: [
              {
                type: 'rabbitmq-binding',
                name: 'removed-message -> orders',
                properties: {
                  exchange: 'removed-message',
                  queue: 'orders',
                  routingKey: ''
                }
              },
              approvedGone
            ]
          },
          fake.connection
        ))
      })

      it('should only unbind what was approved and is still found', () => {
        expect(unbound).toEqual(['removed-message'])
        expect(plan?.resources.map(({ name }) => name)).toEqual([
          'removed-message -> orders'
        ])
      })

      it('should report what was approved but is no longer found', () => {
        expect(plan?.notFound).toEqual([approvedGone])
      })
    })

    describe('with apply, when the broker refuses one unbind', () => {
      let plan: PruningPlan | undefined
      let fake: ReturnType<typeof fakeConnection>

      beforeAll(async () => {
        fake = fakeConnection(['removed-message'])
        ;({ plan } = await pruneTransport({}, { apply: true }, fake.connection))
      })

      it('should still unbind the others, on channels of their own', () => {
        expect(fake.unbound).toEqual(['removed-external-topic'])
        // One to consume on, and one for each unbind
        expect(fake.channelCount()).toEqual(3)
        expect(plan?.removed.map(({ name }) => name)).toEqual([
          'removed-external-topic -> orders'
        ])
      })

      it('should report the one that failed, with its error', () => {
        expect(plan?.failed.map(({ resource }) => resource.name)).toEqual([
          'removed-message -> orders'
        ])
        expect((plan?.failed[0].error as Error).message).toContain(
          'ACCESS-REFUSED'
        )
      })
    })

    describe('when an exchange it handles is not bound to the queue', () => {
      // As when another environment's exchange names were resolved, or provisioning was skipped
      const bindings = queueBindings.filter(
        ({ source }) => source !== 'handled-message'
      )

      describe('without allowMissing', () => {
        let error: unknown
        let unbound: string[]

        beforeAll(async () => {
          const fake = fakeConnection()
          unbound = fake.unbound
          ;({ error } = await pruneTransport(
            {},
            { apply: true },
            fake.connection,
            bindings
          ))
        })

        it('should refuse, naming the missing binding', () => {
          expect(error).toBeInstanceOf(PruneResourcesMissing)
          expect((error as PruneResourcesMissing).missingResources).toEqual([
            expect.stringContaining('handled-message -> orders')
          ])
        })

        it('should unbind nothing', () => {
          expect(unbound).toEqual([])
        })
      })

      describe('with allowMissing', () => {
        let unbound: string[]

        beforeAll(async () => {
          const fake = fakeConnection()
          unbound = fake.unbound
          await pruneTransport(
            {},
            { apply: true, allowMissing: true },
            fake.connection,
            bindings
          )
        })

        it('should prune anyway', () => {
          expect(unbound).toEqual(['removed-message', 'removed-external-topic'])
        })
      })
    })

    describe('when told to keep an exchange it does not handle', () => {
      let plan: PruningPlan | undefined
      let unbound: string[]

      beforeAll(async () => {
        const fake = fakeConnection()
        unbound = fake.unbound
        ;({ plan } = await pruneTransport(
          {},
          { apply: true, keep: ['removed-external-topic'] },
          fake.connection
        ))
      })

      it('should leave its binding', () => {
        expect(unbound).toEqual(['removed-message'])
        expect(plan?.resources.map(({ name }) => name)).toEqual([
          'removed-message -> orders'
        ])
      })
    })

    describe('when the service queue does not exist', () => {
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await pruneTransport({}, {}, undefined, null))
      })

      it('should refuse, naming the queue rather than its bindings', () => {
        expect(error).toBeInstanceOf(PruneResourcesMissing)
        expect((error as PruneResourcesMissing).missingResources).toEqual([
          expect.stringContaining('RabbitMQ queue orders')
        ])
      })

      describe('with allowMissing', () => {
        let plan: PruningPlan | undefined

        beforeAll(async () => {
          ;({ plan } = await pruneTransport(
            {},
            { allowMissing: true },
            undefined,
            null
          ))
        })

        it('should find nothing', () => {
          expect(plan?.resources).toEqual([])
        })
      })
    })

    describe.each([
      { when: 'when the exchange to keep is mistyped', allowMissing: false },
      {
        when: 'when the exchange to keep is mistyped, with allowMissing',
        allowMissing: true
      }
    ])('$when', ({ allowMissing }) => {
      let error: unknown
      let unbound: string[]

      beforeAll(async () => {
        const fake = fakeConnection()
        unbound = fake.unbound
        ;({ error } = await pruneTransport(
          {},
          {
            apply: true,
            keep: ['removed-external-topc'],
            allowMissing
          },
          fake.connection
        ))
      })

      it('should refuse, unbinding nothing', () => {
        expect(error).toBeInstanceOf(PruneResourcesMissing)
        expect((error as Error).message).toContain('removed-external-topc')
        expect(unbound).toEqual([])
      })
    })

    describe('without a management url', () => {
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await pruneTransport({ managementUrl: undefined }))
      })

      it('should fail, saying how to configure it', () => {
        expect(error).toBeInstanceOf(RabbitMqManagementUrlMissing)
        expect((error as RabbitMqManagementUrlMissing).help).toContain(
          'managementUrl'
        )
      })
    })
  })

  describe('when a bus without message types lists what it sends', () => {
    const Handled = defineCommand('handled-command')()
    const Sent = defineEvent('sent-event')<{ at: Date }>()
    let bus: BusInstance
    let logger: IMock<Logger>
    let plan: ProvisioningPlan

    // A dry run doesn't connect to anything
    beforeAll(async () => {
      logger = Mock.ofType<Logger>()
      bus = Bus.configure()
        .withLogger(() => logger.object)
        .withTransport(
          new RabbitMqTransport({
            queueName: 'orders',
            connectionString: 'amqp://guest:guest@0.0.0.0'
          })
        )
        .withHandler(handlerFor(Handled, () => undefined))
        .withSentMessages(Sent)
        .build()
      ;[plan] = await bus.provision({ dryRun: true })
    })

    afterAll(async () => bus.dispose())

    it('should plan an exchange for a message it only sends', () => {
      expect(
        plan.resources
          .filter(({ type }) => type === 'rabbitmq-exchange')
          .map(({ name }) => name)
      ).toEqual(expect.arrayContaining(['handled-command', 'sent-event']))
    })

    it('should allow the service to send it', () => {
      expect(JSON.stringify(plan.runtimePermissions)).toContain('sent-event')
    })

    it('should not warn about messages it does not know', () => {
      logger.verify(l => l.warn(It.isAny(), It.isAny()), Times.never())
      logger.verify(l => l.warn(It.isAny()), Times.never())
    })
  })
})
