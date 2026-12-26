import {
  CoreDependencies,
  Logger,
  ProvisioningPlan,
  TransportHeaderReserved,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { ConsumeMessage } from 'amqplib'
import { EventEmitter } from 'events'
import { IMock, It, Mock, Times } from 'typemoq'
import { RabbitMqResourceCheckRefused } from './error'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { RabbitMqTransport } from './rabbitmq-transport'
import { TestCommand } from './test'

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
          sut.assertSendOptions({ headers: { [headerName]: 'value' } })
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
        sut.assertSendOptions({ headers: { 'x-tenant': 'acme', 'x-delay': 5 } })
      } catch (e) {
        error = e
      }
    })

    it('should accept them', () => {
      expect(error).toBeUndefined()
    })
  })

  describe('when a dry run is provisioned', () => {
    const handlerRegistry = {
      getMessageNames: () => ['handled-message'],
      getExternallyManagedTopicIdentifiers: () => ['external-topic']
    } as any as TransportProvisionOptions['handlerRegistry']
    let plan: ProvisioningPlan

    // A dry run doesn't connect, so no broker is needed
    beforeAll(async () => {
      plan = await new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      }).provision({
        handlerRegistry,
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
    const refusingTransport = () => {
      const transport = new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      })
      transport.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object
      } as any as CoreDependencies)
      let checks = 0
      const channel = {
        on: () => undefined,
        close: async () => undefined,
        checkQueue: async () => {
          checks++
          throw accessRefused
        },
        checkExchange: async () => {
          checks++
          throw accessRefused
        }
      }
      transport['connection'] = {
        createChannel: async () => channel
      } as any
      return { transport, checks: () => checks }
    }

    const initializationOptions = (verifyResources: boolean) => ({
      handlerRegistry: {
        getMessageNames: () => [],
        getExternallyManagedTopicIdentifiers: () => []
      } as any as TransportProvisionOptions['handlerRegistry'],
      sendOnly: false,
      messageNames: [],
      verifyResources,
      autoProvision: false
    })

    describe('at startup', () => {
      let error: unknown

      beforeAll(async () => {
        const { transport } = refusingTransport()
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
      let error: unknown

      beforeAll(async () => {
        const { transport } = refusingTransport()
        transport['verifyResources'] = true
        error = await transport['ensureRetryQueue'](
          {} as any,
          'orders-retry-8ms'
        ).catch((e: unknown) => e)
      })

      it('should throw RabbitMqResourceCheckRefused naming the queue', () => {
        expect(error).toBeInstanceOf(RabbitMqResourceCheckRefused)
        expect(error).toMatchObject({ kind: 'queue', name: 'orders-retry-8ms' })
      })
    })

    describe('and resources are not verified', () => {
      let checks: number
      let error: unknown

      beforeAll(async () => {
        const refusing = refusingTransport()
        error = await refusing.transport
          .initialize(initializationOptions(false))
          .then(async () =>
            refusing.transport['ensureRetryQueue'](
              {} as any,
              'orders-retry-8ms'
            )
          )
          .catch((e: unknown) => e)
        checks = refusing.checks()
      })

      it('should check nothing, at startup or before first use', () => {
        expect(error).toBeUndefined()
        expect(checks).toEqual(0)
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
        handlerRegistry: {} as TransportProvisionOptions['handlerRegistry'],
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
        handlerRegistry: {} as TransportProvisionOptions['handlerRegistry'],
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
      close = async () => {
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
        loggerFactory: () => logger.object
      } as any as CoreDependencies)
      // The second is the one start() checks the queue on
      const channels = [channel, new FakeChannel(), ...nextChannels]
      sut['openConnection'] = async () =>
        ({
          createChannel: async () => channels.shift() ?? new FakeChannel(),
          close: async () => undefined
        }) as any
      await sut.connect({ concurrency: 1 })
      await sut.start()
      return { sut, channel, logger }
    }

    describe('and the channel is lost while the consumer is being restored', () => {
      const checkChannel = new FakeChannel()
      const reopenedChannel = new FakeChannel()
      let channel: FakeChannel
      let sut: RabbitMqTransport

      beforeAll(async () => {
        const check = deferred()
        checkChannel.checkReply = check.promise
        ;({ sut, channel } = await startedTransport([
          checkChannel,
          reopenedChannel
        ]))
        channel.cancelledByBroker(0)
        await settle()
        channel.emit('close')
        await settle()
        check.resolve()
        await settle()
      })

      afterAll(async () => sut.disconnect())

      it('should only consume on the reopened channel', () => {
        expect(channel.consumers).toHaveLength(1)
        expect(reopenedChannel.consumers).toHaveLength(1)
      })

      it('should cancel the consumer on the reopened channel when stopped', async () => {
        await sut.stop()
        expect(reopenedChannel.cancelledTags).toEqual([
          reopenedChannel.consumers[0].tag
        ])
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

    describe('and it is stopped while a reopened channel starts consuming', () => {
      const reopenedChannel = new FakeChannel()

      beforeAll(async () => {
        const consume = deferred()
        reopenedChannel.consumeReply = consume.promise
        const { sut, channel } = await startedTransport([reopenedChannel])
        channel.emit('close')
        await settle()
        await sut.stop()
        consume.resolve()
        await settle()
      })

      it('should cancel the consumer on the reopened channel', () => {
        expect(reopenedChannel.cancelledTags).toHaveLength(1)
        expect(reopenedChannel.cancelledTags).toEqual([
          reopenedChannel.consumers[0].tag
        ])
      })
    })

    describe('and the broker cancels the consumer before a reopened channel is ready', () => {
      const reopenedChannel = new FakeChannel()
      let sut: RabbitMqTransport

      beforeAll(async () => {
        const consume = deferred()
        reopenedChannel.consumeReply = consume.promise
        const started = await startedTransport([reopenedChannel])
        sut = started.sut
        started.channel.emit('close')
        await settle()
        reopenedChannel.cancelledByBroker(0)
        consume.resolve()
        await settle()
      })

      afterAll(async () => sut.disconnect())

      it('should consume again on the reopened channel', () => {
        expect(reopenedChannel.consumers).toHaveLength(2)
      })
    })

    describe('and the queue is missing when the channel is reopened', () => {
      let logger: IMock<Logger>
      let sut: RabbitMqTransport

      beforeAll(async () => {
        const reopenedChannel = new FakeChannel()
        reopenedChannel.consume = async () => {
          throw Object.assign(new Error('NOT_FOUND'), { code: 404 })
        }
        const started = await startedTransport([reopenedChannel])
        ;({ sut, logger } = started)
        started.channel.emit('close')
        await settle()
      })

      afterAll(async () => sut.disconnect())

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
      /**
       * A channel the queue is missing on, once `reply` resolves
       */
      const missingQueueChannel = (
        reply: Promise<void> = Promise.resolve()
      ) => {
        const checkChannel = new FakeChannel()
        checkChannel.checkQueue = async () => {
          await reply
          throw Object.assign(new Error('NOT_FOUND'), { code: 404 })
        }
        return checkChannel
      }

      describe('and the broker then cancels the consumer of the reopened channel', () => {
        const reopenedChannel = new FakeChannel()

        beforeAll(async () => {
          const check = deferred()
          const { sut, channel } = await startedTransport([
            missingQueueChannel(check.promise),
            reopenedChannel,
            missingQueueChannel()
          ])
          await sut.stop()
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
          const started = sut.start()
          await settle()
          channel.emit('close')
          await settle()
          reopenedChannel.cancelledByBroker(0)
          await settle()
          check.resolve()
          await started
          await jest.advanceTimersByTimeAsync(1_000)
          await settle()
          await sut.disconnect()
        })

        afterAll(() => {
          jest.useRealTimers()
        })

        it('should consume again once the queue exists', () => {
          expect(reopenedChannel.consumers).toHaveLength(2)
        })
      })

      describe('and the channel cannot be reopened at first', () => {
        const reopenedChannel = new FakeChannel()

        beforeAll(async () => {
          const check = deferred()
          const failedChannel = new FakeChannel()
          failedChannel.consume = async () => {
            throw Object.assign(new Error('NOT_FOUND'), { code: 404 })
          }
          const { sut, channel } = await startedTransport([
            missingQueueChannel(check.promise),
            failedChannel,
            // Opened by the check, after it finds the queue missing
            new FakeChannel(),
            reopenedChannel
          ])
          await sut.stop()
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
          const started = sut.start()
          await settle()
          channel.emit('close')
          await settle()
          check.resolve()
          await started
          await jest.advanceTimersByTimeAsync(1_000)
          await settle()
          await sut.disconnect()
        })

        afterAll(() => {
          jest.useRealTimers()
        })

        it('should consume once the channel is reopened', () => {
          expect(reopenedChannel.consumers).toHaveLength(1)
        })
      })
    })

    describe('and it is restarted twice while the queue is missing', () => {
      let errors: number
      let channel: FakeChannel

      beforeAll(async () => {
        const missingQueue = () => {
          const checkChannel = new FakeChannel()
          checkChannel.checkQueue = async () => {
            throw Object.assign(new Error('NOT_FOUND'), { code: 404 })
          }
          return checkChannel
        }
        // Every channel after the first finds the queue missing until it's back
        const started = await startedTransport(
          Array.from({ length: 200 }, missingQueue),
          { initialDelay: 1_000 }
        )
        channel = started.channel
        errors = 0
        started.logger
          .setup(l => l.error(It.isAny(), It.isAny()))
          .callback(() => errors++)
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
        for (let restart = 0; restart < 2; restart++) {
          await started.sut.stop()
          await started.sut.start()
          await settle()
        }
        errors = 0
        await jest.advanceTimersByTimeAsync(1_000)
        await settle()
        await started.sut.disconnect()
      })

      afterAll(() => {
        jest.useRealTimers()
      })

      it('should not consume from the missing queue', () => {
        expect(channel.consumers).toHaveLength(1)
      })

      it('should only have one recovery in progress', () => {
        expect(errors).toEqual(1)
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

    describe.each([
      ['recovery is disabled', { enabled: false }],
      ['recovery gives up', { maxRetries: 0 }]
    ])(
      'and the broker cancels the consumer when %s',
      (_name, connectionRecovery) => {
        let channel: FakeChannel
        let logger: IMock<Logger>
        let sut: RabbitMqTransport
        const checkChannel = new FakeChannel()

        beforeAll(async () => {
          checkChannel.checkQueue = async () => {
            throw Object.assign(new Error('NOT_FOUND'), { code: 404 })
          }
          ;({ sut, channel, logger } = await startedTransport(
            [checkChannel],
            connectionRecovery
          ))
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
          checkChannel.checkQueue = async () => undefined
          await sut.stop()
          await sut.start()
          expect(channel.consumers).toHaveLength(2)
        })
      }
    )
  })

  describe('when waiting dead letters keep being refused', () => {
    let logger: IMock<Logger>

    beforeAll(() => {
      jest.useFakeTimers()
      logger = Mock.ofType<Logger>()
      const transport = new RabbitMqTransport({
        queueName: 'orders',
        connectionString: 'amqp://guest:guest@0.0.0.0'
      })
      transport.prepare({
        loggerFactory: () => logger.object
      } as any as CoreDependencies)
      // One every 10 s, for 2 minutes
      for (let i = 0; i <= 12; i++) {
        transport['logStillRefused'](new Error('Refused'))
        jest.advanceTimersByTime(10_000)
      }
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
})
