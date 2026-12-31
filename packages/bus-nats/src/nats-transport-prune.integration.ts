import {
  Bus,
  BusConfiguration,
  BusInstance,
  handlerFor,
  Logger,
  PruneIncomplete,
  PruneOptions,
  PruneResourcesMissing,
  PruningPlan
} from '@node-ts/bus-core'
import { defineEvent, Message } from '@node-ts/bus-messages'
import { silentLogger } from '@node-ts/bus-test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { NatsMessagesUnread } from './error'
import { NatsTransport } from './nats-transport'
import { NATS_URL, TestServer } from './test'

jest.setTimeout(30_000)

const Kept = defineEvent('@node-ts/bus-nats/prune-kept')<{ value: string }>()
const Dropped = defineEvent('@node-ts/bus-nats/prune-dropped')<{
  value: string
}>()

describe('NatsTransport', () => {
  const server = new TestServer()
  const { prefix } = server
  const messagesStream = `${prefix}-messages`
  const subjectOf = (name: string) => `${prefix}.message.${name}`
  const keptSubject = subjectOf('@node-ts/bus-nats/prune-kept')
  const droppedSubject = subjectOf('@node-ts/bus-nats/prune-dropped')
  const sender = configure('sender').asSendOnly().build()

  function configure(queueName: string): BusConfiguration {
    return Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(
        new NatsTransport({
          queueName,
          prefix,
          connection: { servers: NATS_URL },
          ackWaitMs: 2_000
        })
      )
  }

  const keptHandler = handlerFor(Kept, () => undefined)
  const droppedHandler = handlerFor(Dropped, () => undefined)

  /**
   * Provisions a version of a service that handles both messages, and one that only handles the first
   */
  const provisionBoth = async (queueName: string) => {
    const bus = configure(queueName)
      .withHandler(keptHandler)
      .withHandler(droppedHandler)
      .build()
    await bus.provision()
    await bus.dispose()
  }

  const prune = async (
    configuration: BusConfiguration,
    options?: PruneOptions
  ): Promise<PruningPlan> => {
    const bus = configuration.build()
    try {
      const [plan] = await bus.prune(options)
      return plan
    } finally {
      await bus.dispose()
    }
  }

  const errorOf = async (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => undefined,
      error => error
    )

  const filtersOf = async (queueName: string, stream = messagesStream) =>
    (await server.jsm.consumers.info(stream, queueName)).config.filter_subjects

  beforeAll(async () => {
    await server.connect()
    await sender.provision()
    await sender.initialize()
  })

  afterAll(async () => {
    await sender.dispose()
    await server.close()
  })

  describe('when a handler was removed, and none of its messages are waiting', () => {
    const queueName = `removed-${randomUUID()}`
    const resource = {
      type: 'nats-subscription',
      name: `${droppedSubject} -> ${queueName}`,
      properties: {
        subject: droppedSubject,
        consumer: queueName,
        stream: messagesStream
      }
    }
    let found: PruningPlan
    let filtersBefore: string[] | undefined
    let removed: PruningPlan
    let foundAgain: PruningPlan

    beforeAll(async () => {
      await provisionBoth(queueName)
      found = await prune(configure(queueName).withHandler(keptHandler))
      filtersBefore = await filtersOf(queueName)
      removed = await prune(configure(queueName).withHandler(keptHandler), {
        apply: true,
        only: found.resources
      })
      foundAgain = await prune(configure(queueName).withHandler(keptHandler))
    })

    it('should find its subscription, and remove nothing without apply', () => {
      expect(found).toMatchObject({ resources: [resource], removed: [] })
      expect(filtersBefore).toEqual(
        expect.arrayContaining([keptSubject, droppedSubject])
      )
    })

    it('should remove only that with apply', async () => {
      expect(removed).toMatchObject({
        resources: [resource],
        removed: [resource],
        failed: [],
        notFound: []
      })
      expect(await filtersOf(queueName)).toEqual([keptSubject])
    })

    it('should find nothing after that', () => {
      expect(foundAgain.resources).toEqual([])
    })
  })

  describe('when a message arrives just before its subscription is removed', () => {
    const queueName = `late-${randomUUID()}`
    let error: PruneIncomplete
    let filters: string[] | undefined

    beforeAll(async () => {
      await provisionBoth(queueName)
      const publishScript = `
        const { connect } = require('@nats-io/transport-node')
        const { jetstream } = require('@nats-io/jetstream')
        connect({ servers: '${NATS_URL}' }).then(async connection => {
          await jetstream(connection).publish('${droppedSubject}', '{}')
          await connection.close()
        })`
      const logger: Logger = {
        ...silentLogger,
        // It has been checked for unread messages by then
        info: message => {
          if (message === 'Removing a subscription') {
            // A logger isn't awaited, so another process has to do it
            execFileSync(process.execPath, ['-e', publishScript], {
              cwd: __dirname
            })
          }
        }
      }
      error = (await errorOf(
        prune(
          configure(queueName)
            .withLogger(() => logger)
            .withHandler(keptHandler),
          { apply: true }
        )
      )) as PruneIncomplete
      filters = await filtersOf(queueName)
      // It would keep the message, which the next tests would count
      await server.jsm.consumers.delete(messagesStream, queueName)
    })

    it('should leave it as it is', () => {
      expect(error).toBeInstanceOf(PruneIncomplete)
      expect(filters).toContain(droppedSubject)
    })
  })

  describe('when messages of a removed handler are waiting', () => {
    const queueName = `unread-${randomUUID()}`
    const other = `other-${randomUUID()}`
    const events = new EventEmitter()
    let found: PruningPlan
    let error: PruneIncomplete
    let filters: string[] | undefined
    let otherPlan: PruningPlan
    let received: string[]
    let plan: PruningPlan

    beforeAll(async () => {
      await provisionBoth(queueName)
      await provisionBoth(other)
      await sender.publish(Kept({ value: 'kept' }))
      await sender.publish(Dropped({ value: 'first' }))
      await sender.publish(Dropped({ value: 'second' }))
      const configured = () => configure(queueName).withHandler(keptHandler)
      found = await prune(configured())
      error = (await errorOf(
        prune(configured(), { apply: true })
      )) as PruneIncomplete
      filters = await filtersOf(queueName)

      const receive = async (service: string) => {
        const values: string[] = []
        const bus = configure(service)
          .withHandler(keptHandler)
          .withHandler(
            handlerFor(Dropped, ({ value }) => {
              values.push(value)
              events.emit(service)
            })
          )
          .build()
        await bus.initialize()
        const receivedBoth = (async () => {
          while (values.length < 2) {
            await once(events, service)
          }
        })()
        await bus.start()
        await receivedBoth
        await bus.dispose()
        return values
      }
      // Only this service has received them, so they're still in the stream for the other one
      await receive(other)
      otherPlan = await prune(configure(other).withHandler(keptHandler), {
        apply: true
      })
      received = await receive(queueName)
      plan = await prune(configured(), { apply: true })
    })

    it('should say how many without apply', () => {
      expect(found.resources).toEqual([
        {
          type: 'nats-subscription',
          name: `${droppedSubject} -> ${queueName}`,
          properties: {
            subject: droppedSubject,
            consumer: queueName,
            stream: messagesStream,
            unreadMessages: 2
          }
        }
      ])
    })

    it('should leave the subscription with apply', () => {
      expect(error).toBeInstanceOf(PruneIncomplete)
      expect(filters).toContain(droppedSubject)
    })

    it('should say what is waiting, and what to do', () => {
      const [{ failed }] = error.plans
      const [{ error: reason }] = failed
      expect(reason).toBeInstanceOf(NatsMessagesUnread)
      expect(reason).toMatchObject({
        message: expect.stringContaining('Up to 2 messages'),
        help: expect.stringContaining(
          `nats consumer edit ${messagesStream} ${queueName} --filter '${keptSubject}'`
        )
      })
    })

    it('should not count them for a service that has received them', () => {
      expect(otherPlan.removed).toHaveLength(1)
    })

    it('should still deliver them to a version that handles them', () => {
      expect([...received].sort()).toEqual(['first', 'second'])
    })

    it('should remove the subscription after that', () => {
      expect(plan.removed).toHaveLength(1)
    })
  })

  describe('when a message of a removed handler is being handled', () => {
    const queueName = `in-hand-${randomUUID()}`
    const events = new EventEmitter()
    let bus: BusInstance
    let error: unknown

    beforeAll(async () => {
      bus = configure(queueName)
        .withHandler(keptHandler)
        .withHandler(
          handlerFor(Dropped, async () => {
            const finished = once(events, 'finish')
            events.emit('handling')
            await finished
          })
        )
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.start()
      const handling = once(events, 'handling')
      await sender.publish(Dropped({ value: 'in hand' }))
      await handling
      error = await errorOf(
        prune(configure(queueName).withHandler(keptHandler), { apply: true })
      )
      events.emit('finish')
    })

    afterAll(async () => bus.dispose())

    it('should leave the subscription, since the message may have to be retried', async () => {
      expect(error).toBeInstanceOf(PruneIncomplete)
      expect(await filtersOf(queueName)).toContain(droppedSubject)
    })
  })

  describe('when the last handler was removed', () => {
    const queueName = `last-${randomUUID()}`
    let consumer: unknown

    beforeAll(async () => {
      const bus = configure(queueName).withHandler(droppedHandler).build()
      await bus.provision()
      await bus.dispose()
      await prune(configure(queueName), { apply: true, allowEmpty: true })
      consumer = await errorOf(
        server.jsm.consumers.info(messagesStream, queueName)
      )
    })

    it('should delete the consumer, since one without subjects gets every message', () => {
      expect(consumer).toMatchObject({ code: 10014 })
    })
  })

  describe('when a custom handler was removed', () => {
    const queueName = `custom-${randomUUID()}`
    const stream = `${prefix}-uploads`
    const subject = `${prefix}-uploads.created`
    let plan: PruningPlan
    let consumer: unknown

    beforeAll(async () => {
      await server.jsm.streams.add({ name: stream, subjects: [subject] })
      const bus = configure(queueName)
        .withHandler(keptHandler)
        .withCustomHandler<Message>(async () => undefined, {
          resolveWith: () => false,
          topicIdentifier: subject
        })
        .build()
      await bus.provision()
      await bus.dispose()
      plan = await prune(configure(queueName).withHandler(keptHandler), {
        apply: true
      })
      consumer = await errorOf(
        server.jsm.consumers.info(stream, `${prefix}~${queueName}`)
      )
    })

    it('should remove its subscription in the stream of others', () => {
      expect(plan.removed.map(({ name }) => name)).toEqual([
        `${subject} -> ${prefix}~${queueName}`
      ])
      expect(consumer).toMatchObject({ code: 10014 })
    })
  })

  describe('when a subscription is to be kept', () => {
    const queueName = `keep-${randomUUID()}`

    beforeAll(async () => provisionBoth(queueName))

    it.each([
      ['the name of its message', '@node-ts/bus-nats/prune-dropped'],
      ['its subject', droppedSubject]
    ])('should leave it, by %s', async (_, name) => {
      const plan = await prune(configure(queueName).withHandler(keptHandler), {
        apply: true,
        keep: [name]
      })
      expect(plan.resources).toEqual([])
      expect(await filtersOf(queueName)).toContain(droppedSubject)
    })

    it('should refuse if there is none', async () => {
      const error = await errorOf(
        prune(configure(queueName).withHandler(keptHandler), {
          apply: true,
          keep: ['a-typo']
        })
      )
      expect(error).toBeInstanceOf(PruneResourcesMissing)
    })
  })

  describe('when the bus needs something that was not provisioned', () => {
    it('should refuse', async () => {
      const error = await errorOf(
        prune(configure(`new-${randomUUID()}`).withHandler(keptHandler), {
          apply: true
        })
      )
      expect(error).toBeInstanceOf(PruneResourcesMissing)
    })
  })
})
