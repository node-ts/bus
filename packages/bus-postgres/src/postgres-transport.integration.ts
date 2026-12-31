import {
  Bus,
  BusInstance,
  deadLetter,
  DefaultHandlerRegistry,
  DefaultMessageSerializer,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  JsonSerializer,
  Logger,
  MessageFailure,
  ProvisioningPlan,
  RecoverabilityPolicy,
  ResourcesNotProvisioned,
  retry,
  serializeError,
  sleep
} from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import {
  messageTypes,
  TestCommand,
  TestOutboxCommand,
  TestOutboxEvent,
  TestSystemMessage,
  transportTests
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Pool, PoolConfig, QueryConfig } from 'pg'
import { It, Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'
import { PostgresTransportConfiguration } from './postgres-transport-configuration'

jest.setTimeout(30_000)

const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}

const TRANSPORT_SCHEMA = 'transport_tests'
const UNPROVISIONED_SCHEMA = 'transport_unprovisioned'
const EARLIER_SCHEMA = 'transport_earlier_version'
const DRY_RUN_SCHEMA = 'transport_dry_run'
const RECEIVING_SCHEMA = 'transport_receiving'
const OUTBOX_SCHEMA = 'transport_outbox'
const OVERLAP_SCHEMA = 'transport_outbox_overlap'
const REFUSING_SCHEMA = 'transport_refusing'

const TEST_SCHEMAS = [
  TRANSPORT_SCHEMA,
  UNPROVISIONED_SCHEMA,
  EARLIER_SCHEMA,
  DRY_RUN_SCHEMA,
  RECEIVING_SCHEMA,
  OUTBOX_SCHEMA,
  OVERLAP_SCHEMA,
  REFUSING_SCHEMA
]

/**
 * How long a test waits for something that should happen well before the transport's next poll
 */
const PROMPTLY_MS = 5_000

const configuration: PostgresTransportConfiguration = {
  queueName: '@node-ts/bus-postgres-transport-test',
  schemaName: TRANSPORT_SCHEMA,
  connection
}

const silentLogger = () => Mock.ofType<Logger>().object

// JSON.parse reads this, but JSON.stringify runs out of stack writing what it reads
const NESTED_JSON = `${'['.repeat(5_000)}${']'.repeat(5_000)}`

/**
 * Resolves with what a promise resolves with, or `'timed out'` once `ms` has passed
 */
const within = async <T>(promise: Promise<T>, ms: number) => {
  let timeout: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<'timed out'>(resolve => {
        timeout = setTimeout(() => resolve('timed out'), ms)
      })
    ])
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * A pool that holds back the result of each claim, as a slow round trip to the database would, and emits `delaying`
 * once the claim has run and its result is being held back
 */
class SlowClaimPool extends Pool {
  readonly events = new EventEmitter()
  claimDelayMs = 0
  delaying = 0

  constructor(config: PoolConfig) {
    super(config)
    this.on('connect', client => {
      const query = client.query.bind(client) as (
        ...args: unknown[]
      ) => Promise<unknown>
      Object.assign(client, {
        query: async (...args: unknown[]) => {
          const delay = this.claimDelayMs
          const result = await query(...args)
          const { text } = args[0] as Partial<QueryConfig>
          if (text?.includes('for update skip locked') && delay) {
            this.delaying++
            this.events.emit('delaying')
            await sleep(delay)
            this.delaying--
          }
          return result
        }
      })
    })
  }
}

/**
 * Moves a queue's dead letters back to it, as the docs show
 */
const redriveSql = (schemaName: string) => `
  with redriven as (
    delete from "${schemaName}".transport_dead_letters
    where queue = $1
    returning queue, body, attributes, headers
  )
  insert into "${schemaName}".transport_messages (queue, body, attributes, headers, visible_at)
  select queue, body, attributes, headers - 'bus-failure', now()
  from redriven;`

describe('PostgresTransport', () => {
  const postgres = new Pool(connection)
  const transport = new PostgresTransport(configuration)
  const messageSerializer = new DefaultMessageSerializer(
    new JsonSerializer(),
    new DefaultHandlerRegistry(),
    { messages: {}, types: {} }
  )

  const publishSystemMessage = async (systemMessage: string) => {
    await postgres.query(
      `
      insert into "${TRANSPORT_SCHEMA}".transport_messages (queue, body, attributes, headers, visible_at)
      select queue, $2, $3, '{}', now()
      from "${TRANSPORT_SCHEMA}".transport_subscriptions
      where message_name = $1;`,
      [
        TestSystemMessage.NAME,
        JSON.stringify(new TestSystemMessage()),
        JSON.stringify({
          messageId: randomUUID(),
          attributes: { systemMessage },
          stickyAttributes: {}
        })
      ]
    )
  }

  const readAllFromDeadLetterQueue = async () => {
    // Wait for a message to arrive, to give the handler time to fail it
    while (true) {
      const { rowCount } = await postgres.query(
        `select 1 from "${TRANSPORT_SCHEMA}".transport_dead_letters where queue = $1;`,
        [configuration.queueName]
      )
      if (rowCount) {
        break
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const { rows } = await postgres.query(
      `delete from "${TRANSPORT_SCHEMA}".transport_dead_letters where queue = $1 returning body, attributes, headers;`,
      [configuration.queueName]
    )
    return (
      rows as {
        body: string
        attributes: MessageAttributes
        headers: Record<string, unknown>
      }[]
    ).map(row => ({
      message: messageSerializer.deserialize(row.body) as Message,
      attributes: row.attributes,
      failure: fromFailureHeader(row.headers[FAILURE_HEADER])
    }))
  }

  beforeAll(async () => {
    for (const schema of TEST_SCHEMAS) {
      await postgres.query(`drop schema if exists "${schema}" cascade;`)
    }
  })

  afterAll(async () => postgres.end())

  transportTests(
    transport,
    publishSystemMessage,
    TestSystemMessage.NAME,
    readAllFromDeadLetterQueue,
    {
      accepted: [{ path: String.raw`C:\u0000 \\ud83d 😀` }],
      refused: [{ text: 'a\0b' }, { text: 'a\ud83d' }, { 'a\0b': 1 }]
    },
    { reportsUnreadableMessages: true }
  )

  describe('when reading the endpoint name', () => {
    it('should be the queue name', () => {
      expect(transport.endpointName).toEqual(configuration.queueName)
    })
  })

  describe('when a bus initializes before its resources are provisioned', () => {
    let error: unknown

    beforeAll(async () => {
      const bus = Bus.configure()
        .withLogger(silentLogger)
        .withMessageTypes(messageTypes)
        .withTransport(
          new PostgresTransport({
            ...configuration,
            schemaName: UNPROVISIONED_SCHEMA
          })
        )
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      try {
        await bus.initialize()
      } catch (e) {
        error = e
      }
      await bus.dispose()
    })

    it('should fail with ResourcesNotProvisioned, naming the missing schema', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `Postgres schema "${UNPROVISIONED_SCHEMA}"`
      ])
    })

    describe('and only its tables have been provisioned', () => {
      let tablesOnlyError: unknown

      beforeAll(async () => {
        // A send-only bus provisions the tables, but no queue or subscriptions
        const sendOnlyBus = Bus.configure()
          .withLogger(silentLogger)
          .withTransport(
            new PostgresTransport({
              ...configuration,
              schemaName: UNPROVISIONED_SCHEMA
            })
          )
          .asSendOnly()
          .build()
        await sendOnlyBus.provision()
        await sendOnlyBus.dispose()

        const bus = Bus.configure()
          .withLogger(silentLogger)
          .withMessageTypes(messageTypes)
          .withTransport(
            new PostgresTransport({
              ...configuration,
              schemaName: UNPROVISIONED_SCHEMA
            })
          )
          .withHandler(handlerFor(TestCommand, () => undefined))
          .build()
        try {
          await bus.initialize()
        } catch (e) {
          tablesOnlyError = e
        }
        await bus.dispose()
      })

      it('should name the missing queue and subscription', () => {
        expect(tablesOnlyError).toBeInstanceOf(ResourcesNotProvisioned)
        expect(
          (tablesOnlyError as ResourcesNotProvisioned).missingResources
        ).toEqual([
          `Postgres transport queue ${configuration.queueName}`,
          `Postgres transport subscription ${TestCommand.NAME} -> ${configuration.queueName}`
        ])
      })
    })
  })

  describe('when its messages table was made before it counted abandoned deliveries', () => {
    const events = new EventEmitter()
    const handled: string[] = []
    let error: unknown
    let bus: BusInstance

    const createBus = () =>
      Bus.configure()
        .withLogger(silentLogger)
        .withMessageTypes(messageTypes)
        .withTransport(
          new PostgresTransport({
            ...configuration,
            schemaName: EARLIER_SCHEMA
          })
        )
        .withHandler(
          handlerFor(TestCommand, ({ value }) => {
            handled.push(value)
            events.emit('handled')
          })
        )
        .build()

    beforeAll(async () => {
      const earlierBus = createBus()
      await earlierBus.provision()
      await earlierBus.dispose()
      await postgres.query(
        `alter table "${EARLIER_SCHEMA}".transport_messages drop column failed_attempts, drop column abandoned_deliveries;`
      )

      const unprovisionedBus = createBus()
      error = await unprovisionedBus.initialize().catch((e: unknown) => e)
      await unprovisionedBus.dispose()

      bus = createBus()
      await bus.provision()
      await bus.initialize()
      await bus.start()
      const received = once(events, 'handled')
      await bus.send(new TestCommand('sent after', new Date()))
      await received
    })

    afterAll(async () => bus.dispose())

    it('should not initialize, naming the missing columns', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `Postgres column failed_attempts of table "${EARLIER_SCHEMA}"."transport_messages"`,
        `Postgres column abandoned_deliveries of table "${EARLIER_SCHEMA}"."transport_messages"`
      ])
    })

    it('should handle messages once it is provisioned again', () => {
      expect(handled).toEqual(['sent after'])
    })
  })

  describe('when provisioning as a dry run', () => {
    let plan: ProvisioningPlan[]
    let schemaExists: boolean

    beforeAll(async () => {
      const bus = Bus.configure()
        .withLogger(silentLogger)
        .withMessageTypes(messageTypes)
        .withTransport(
          new PostgresTransport({
            ...configuration,
            schemaName: DRY_RUN_SCHEMA
          })
        )
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      plan = await bus.provision({ dryRun: true })
      await bus.dispose()
      const { rowCount } = await postgres.query(
        'select 1 from pg_namespace where nspname = $1;',
        [DRY_RUN_SCHEMA]
      )
      schemaExists = rowCount === 1
    })

    it('should create nothing', () => {
      expect(schemaExists).toEqual(false)
    })

    it('should plan the queue and its subscription', () => {
      const transportPlan = plan.find(
        ({ adapter }) => adapter === 'PostgresTransport'
      )!
      expect(transportPlan.resources).toEqual(
        expect.arrayContaining([
          {
            type: 'postgres-transport-queue',
            name: configuration.queueName
          },
          {
            type: 'postgres-transport-subscription',
            name: `${TestCommand.NAME} -> ${configuration.queueName}`,
            properties: {
              messageName: TestCommand.NAME,
              queue: configuration.queueName
            }
          }
        ])
      )
    })

    it('should list the grants the transport needs at runtime', () => {
      const transportPlan = plan.find(
        ({ adapter }) => adapter === 'PostgresTransport'
      )!
      expect(transportPlan.runtimePermissions).toEqual({
        format: 'sql',
        document: [
          `GRANT USAGE ON SCHEMA "${DRY_RUN_SCHEMA}" TO <runtime_role>;`,
          `GRANT SELECT, INSERT, UPDATE, DELETE ON "${DRY_RUN_SCHEMA}"."transport_messages" TO <runtime_role>;`,
          `GRANT SELECT ON "${DRY_RUN_SCHEMA}"."transport_queues" TO <runtime_role>;`,
          `GRANT SELECT ON "${DRY_RUN_SCHEMA}"."transport_subscriptions" TO <runtime_role>;`,
          `GRANT INSERT ON "${DRY_RUN_SCHEMA}"."transport_dead_letters" TO <runtime_role>;`
        ]
      })
    })
  })

  describe('when receiving', () => {
    const queueName = 'transport-receiving'

    /**
     * Builds, initializes and starts a bus on the receiving schema, which records the failed attempts of each
     * receipt
     */
    const startBus = async (
      transportConfiguration: Partial<PostgresTransportConfiguration>,
      handle: (command: TestCommand) => Promise<void>,
      options: {
        concurrency?: number
        pool?: Pool
        /**
         * The failed attempts and abandoned deliveries of each receipt
         */
        receipts?: [number, number | undefined][]
        abandonedMessageLimit?: number
        recoverability?: RecoverabilityPolicy
      } = {}
    ): Promise<BusInstance> => {
      const transportOptions = {
        ...configuration,
        queueName,
        schemaName: RECEIVING_SCHEMA,
        ...transportConfiguration
      }
      const configure = Bus.configure()
      if (options.recoverability) {
        configure.withRecoverability(options.recoverability)
      }
      if (options.abandonedMessageLimit) {
        configure.withAbandonedMessageLimit(options.abandonedMessageLimit)
      }
      const bus = configure
        .withLogger(silentLogger)
        // Some of these handlers outlast the timeout on purpose. The lease tests cover renewing it.
        .withMaxLeaseRenewal(0)
        .withMessageTypes(messageTypes)
        .withTransport(
          options.pool
            ? new PostgresTransport(transportOptions, options.pool)
            : new PostgresTransport(transportOptions)
        )
        .withConcurrency(options.concurrency ?? 1)
        .withAutoProvision()
        .withMiddleware({
          incoming: async (context, next) => {
            const { failedAttempts, abandonedDeliveries } =
              context.transportMessage
            options.receipts?.push([failedAttempts, abandonedDeliveries])
            await next()
          }
        })
        .withHandler(handlerFor(TestCommand, async command => handle(command)))
        .build()
      await bus.initialize()
      await bus.start()
      return bus
    }

    describe('and a notification arrives before the next poll', () => {
      const value = randomUUID()
      let bus: BusInstance
      let received: unknown

      beforeAll(async () => {
        const handled = Promise.withResolvers<string>()
        bus = await startBus({ pollIntervalMs: 60_000 }, async command =>
          handled.resolve(command.value)
        )
        await bus.send(new TestCommand(value, new Date()))
        received = await within(handled.promise, PROMPTLY_MS)
      })

      afterAll(async () => bus.dispose())

      it('should receive the message straight away', () => {
        expect(received).toEqual(value)
      })
    })

    describe('and listening is off', () => {
      const value = randomUUID()
      let bus: BusInstance
      let received: unknown

      beforeAll(async () => {
        const handled = Promise.withResolvers<string>()
        bus = await startBus(
          { listen: false, pollIntervalMs: 100 },
          async command => handled.resolve(command.value)
        )
        await bus.send(new TestCommand(value, new Date()))
        received = await within(handled.promise, PROMPTLY_MS)
      })

      afterAll(async () => bus.dispose())

      it('should receive the message on the next poll', () => {
        expect(received).toEqual(value)
      })
    })

    describe('and a notification arrives while no read is waiting', () => {
      const pool = new SlowClaimPool(connection)
      const releaseFirst = Promise.withResolvers<void>()
      let bus: BusInstance
      let received: unknown

      beforeAll(async () => {
        const firstHandling = Promise.withResolvers<void>()
        const secondHandled = Promise.withResolvers<string>()
        pool.claimDelayMs = 300
        bus = await startBus(
          { pollIntervalMs: 60_000 },
          async command => {
            if (command.value === 'first') {
              firstHandling.resolve()
              await releaseFirst.promise
            } else {
              secondHandled.resolve(command.value)
            }
          },
          { concurrency: 2, pool }
        )
        await bus.send(new TestCommand('first', new Date()))
        await firstHandling.promise
        // The other read was woken when the first message was claimed. Once its claim has found nothing, and before
        // it's waiting, the second message is sent, so its notification comes while no read is waiting.
        if (pool.delaying === 0) {
          await once(pool.events, 'delaying')
        }
        await bus.send(new TestCommand('second', new Date()))
        received = await within(secondHandled.promise, PROMPTLY_MS)
      })

      afterAll(async () => {
        releaseFirst.resolve()
        await bus.dispose()
        await pool.end()
      })

      it('should receive the message straight away rather than on the next poll', () => {
        expect(received).toEqual('second')
      })
    })

    describe('and it is given a pool with a password of its own', () => {
      const url = new URL(connection.connectionString)
      const applicationName = `transport-password-${randomUUID()}`
      // A password that's set on its own, rather than in a connection string, is hidden in the pool's options
      const pool = new Pool({
        host: url.hostname,
        port: Number(url.port),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: url.pathname.slice(1),
        application_name: applicationName
      })
      let bus: BusInstance
      let listeningConnections: number

      beforeAll(async () => {
        bus = await startBus(
          { pollIntervalMs: 60_000 },
          async () => undefined,
          {
            pool
          }
        )
        const { rows } = await postgres.query(
          "select count(*)::int as count from pg_stat_activity where application_name = $1 and query ilike 'LISTEN%';",
          [applicationName]
        )
        listeningConnections = (rows as { count: number }[])[0].count
      })

      afterAll(async () => {
        await bus.dispose()
        await pool.end()
      })

      it('should listen on a connection made with its settings', () => {
        expect(listeningConnections).toEqual(1)
      })
    })

    describe('and the transport is stopped while a claim that finds nothing is in flight', () => {
      const pool = new SlowClaimPool(connection)
      let bus: BusInstance
      let stopped: unknown

      beforeAll(async () => {
        pool.claimDelayMs = 300
        const claimHeldBack = once(pool.events, 'delaying')
        bus = await startBus(
          { pollIntervalMs: 60_000 },
          async () => undefined,
          {
            pool
          }
        )
        await claimHeldBack
        stopped = await within(
          bus.stop().then(() => 'stopped'),
          PROMPTLY_MS
        )
      })

      afterAll(async () => {
        await bus.dispose()
        await pool.end()
      })

      it('should stop', () => {
        expect(stopped).toEqual('stopped')
      })
    })

    describe('and a message is not settled before its visibility timeout ends', () => {
      const receipts: [number, number | undefined][] = []
      let bus: BusInstance

      beforeAll(async () => {
        const secondReceipt = Promise.withResolvers<void>()
        const firstHandled = Promise.withResolvers<void>()
        bus = await startBus(
          { visibilityTimeoutMs: 200, pollIntervalMs: 50 },
          async () => {
            if (receipts.length === 1) {
              // Still handling the first receipt when the second arrives
              await secondReceipt.promise
              firstHandled.resolve()
            } else {
              secondReceipt.resolve()
            }
          },
          { concurrency: 2, receipts }
        )
        await bus.send(new TestCommand(randomUUID(), new Date()))
        await firstHandled.promise
      })

      afterAll(async () => bus.dispose())

      it('should receive it again, counting the expired receipt as abandoned rather than failed', () => {
        expect(receipts).toEqual([
          [0, 0],
          [0, 1]
        ])
      })
    })

    describe('and handling a message always outlasts its visibility timeout', () => {
      const receipts: [number, number | undefined][] = []
      const messageId = randomUUID()
      let bus: BusInstance
      let failure: MessageFailure | undefined

      beforeAll(async () => {
        const released = Promise.withResolvers<void>()
        bus = await startBus(
          { visibilityTimeoutMs: 200, pollIntervalMs: 50 },
          async () => released.promise,
          { concurrency: 4, receipts, abandonedMessageLimit: 3 }
        )
        await bus.send(new TestCommand('outlasting', new Date()), { messageId })
        while (!failure) {
          const { rows } = await postgres.query(
            `select headers from "${RECEIVING_SCHEMA}".transport_dead_letters where queue = $1 and attributes->>'messageId' = $2;`,
            [queueName, messageId]
          )
          failure = fromFailureHeader(
            (rows as { headers: Record<string, unknown> }[])[0]?.headers[
              FAILURE_HEADER
            ]
          )
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        released.resolve()
      })

      afterAll(async () => bus.dispose())

      it('should dead-letter it once it has been abandoned as often as the limit', () => {
        expect(failure).toMatchObject({
          error: { name: 'MessageAbandoned' },
          failedAttempts: 0
        })
      })

      it('should not handle it more often than that', () => {
        expect(receipts.length).toBeLessThanOrEqual(3)
      })
    })

    describe('and a message cannot be parsed', () => {
      let bus: BusInstance
      let remaining: number | null
      let failure: MessageFailure | undefined

      beforeAll(async () => {
        bus = await startBus({}, async () => undefined)
        const { rows } = await postgres.query(
          `
          insert into "${RECEIVING_SCHEMA}".transport_messages (queue, body, attributes, headers, visible_at)
          values ($1, 'not json', '{}', '{}', now())
          returning id;`,
          [queueName]
        )
        const id = (rows as { id: string }[])[0].id
        while (!failure) {
          const deadLetters = await postgres.query(
            `select headers from "${RECEIVING_SCHEMA}".transport_dead_letters where queue = $1 and body = 'not json';`,
            [queueName]
          )
          failure = fromFailureHeader(
            (deadLetters.rows as { headers: Record<string, unknown> }[])[0]
              ?.headers[FAILURE_HEADER]
          )
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        remaining = (
          await postgres.query(
            `select 1 from "${RECEIVING_SCHEMA}".transport_messages where id = $1;`,
            [id]
          )
        ).rowCount
      })

      afterAll(async () => bus.dispose())

      it('should remove it from the queue', () => {
        expect(remaining).toEqual(0)
      })

      it('should move it to the dead letter table with the parse error', () => {
        expect(failure!.failedAttempts).toEqual(1)
        expect(failure!.endpoint).toEqual(queueName)
      })
    })

    describe.each([
      {
        name: 'a message with a deeply nested messageId fails',
        queue: 'transport-nested-message-id',
        attributes: `{"messageId":${NESTED_JSON}}`,
        createError: () => new Error('Fails every time'),
        error: { name: 'Error', message: 'Fails every time' }
      },
      {
        name: 'a handler throws an error with deeply nested data',
        queue: 'transport-nested-error-data',
        attributes: '{}',
        createError: () =>
          Object.assign(new TypeError('Fails every time'), {
            data: JSON.parse(NESTED_JSON) as unknown
          }),
        error: { name: 'TypeError', message: 'Fails every time' }
      },
      {
        name: 'a handler throws an error with a deeply nested name and stack',
        queue: 'transport-nested-error-name',
        attributes: '{}',
        createError: () =>
          Object.assign(new TypeError('Fails every time'), {
            name: JSON.parse(NESTED_JSON) as unknown,
            stack: JSON.parse(NESTED_JSON) as unknown
          }),
        error: { name: 'TypeError', message: 'Fails every time' }
      },
      {
        name: 'a handler throws an object without a prototype',
        queue: 'transport-no-prototype',
        attributes: '{}',
        createError: () => Object.create(null) as unknown,
        error: { name: 'NonError' }
      }
    ])('and $name', ({ queue, attributes, createError, error }) => {
      const receipts: [number, number | undefined][] = []
      let bus: BusInstance
      let deadLetters: { headers: Record<string, unknown> }[] = []
      let remaining: number | null

      beforeAll(async () => {
        bus = await startBus(
          { queueName: queue },
          async () => {
            throw createError()
          },
          {
            receipts,
            recoverability: ({ failedAttempts }) =>
              failedAttempts < 2 ? retry(0) : deadLetter()
          }
        )
        await postgres.query(
          `
          insert into "${RECEIVING_SCHEMA}".transport_messages (queue, body, attributes, headers, visible_at)
          values ($1, $2, $3, '{}', now());`,
          [
            queue,
            JSON.stringify(new TestCommand(randomUUID(), new Date())),
            attributes
          ]
        )
        while (!deadLetters.length) {
          await new Promise(resolve => setTimeout(resolve, 50))
          const { rows } = await postgres.query(
            `select headers from "${RECEIVING_SCHEMA}".transport_dead_letters where queue = $1;`,
            [queue]
          )
          deadLetters = rows as typeof deadLetters
        }
        remaining = (
          await postgres.query(
            `select 1 from "${RECEIVING_SCHEMA}".transport_messages where queue = $1;`,
            [queue]
          )
        ).rowCount
      })

      afterAll(async () => bus.dispose())

      it('should retry it, counting the failed attempt', () => {
        expect(receipts).toEqual([
          [0, 0],
          [1, 0]
        ])
      })

      it('should dead-letter it once, with its failure', () => {
        expect(remaining).toEqual(0)
        expect(deadLetters).toHaveLength(1)
        const failure = fromFailureHeader(
          deadLetters[0].headers[FAILURE_HEADER]
        )
        expect(failure).toMatchObject({
          error,
          failedAttempts: 2,
          endpoint: queue
        })
        expect(failure!.messageId).toBeUndefined()
      })
    })
  })

  describe('when messages are handled', () => {
    describe('with withOutbox() on the same database', () => {
      const queueName = 'transport-outbox'
      const events = new EventEmitter()
      const received: TestOutboxEvent[] = []
      const handledRunIds: string[] = []
      const redrivenRunIds = new Set<string>()
      let bus: BusInstance

      const receivedFrom = (runId: string) =>
        received.filter(event => event.runId === runId)

      const waitForEvent = async (runId: string): Promise<void> =>
        new Promise(resolve => {
          const listener = (receivedRunId: string) => {
            if (receivedRunId === runId) {
              events.off('received', listener)
              resolve()
            }
          }
          events.on('received', listener)
        })

      /**
       * Sends a command and waits for the event its handler publishes, so every message sent before it has been
       * handled, since the bus handles one message at a time in the order they were sent
       */
      const drain = async (): Promise<void> => {
        const runId = randomUUID()
        const eventReceived = waitForEvent(runId)
        await bus.send(new TestOutboxCommand(runId, 'publish'))
        await eventReceived
      }

      beforeAll(async () => {
        const outboxConfiguration = {
          connection,
          schemaName: OUTBOX_SCHEMA
        }
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withMessageTypes(messageTypes)
          .withTransport(
            new PostgresTransport({
              ...outboxConfiguration,
              queueName,
              pollIntervalMs: 100
            })
          )
          .withPersistence(new PostgresPersistence(outboxConfiguration))
          .withOutbox()
          .withAutoProvision()
          .withRecoverability(({ message, failedAttempts }) => {
            if (failedAttempts < 2) {
              return retry(0)
            }
            events.emit('dead-lettered', (message as TestOutboxCommand).runId)
            return deadLetter()
          })
          .withHandler(
            handlerFor(
              TestOutboxCommand,
              async ({ runId, scenario }, _, ctx) => {
                handledRunIds.push(runId)
                await ctx.publish(new TestOutboxEvent(runId, scenario))
                if (scenario === 'fail' && !redrivenRunIds.has(runId)) {
                  throw new Error('Handler failed')
                }
              }
            )
          )
          .withHandler(
            handlerFor(TestOutboxEvent, event => {
              received.push(event)
              events.emit('received', event.runId)
            })
          )
          .build()
        await bus.initialize()
        await bus.start()
      })

      afterAll(async () => bus.dispose())

      describe('and a handler publishes an event', () => {
        const runId = randomUUID()

        beforeAll(async () => {
          const eventReceived = waitForEvent(runId)
          await bus.send(new TestOutboxCommand(runId, 'publish'))
          await eventReceived
        })

        it('should deliver the event once its transaction is committed', () => {
          expect(receivedFrom(runId)).toHaveLength(1)
        })
      })

      describe('and a handler fails after publishing an event', () => {
        const runId = randomUUID()

        beforeAll(async () => {
          const deadLettered = once(events, 'dead-lettered')
          await bus.send(new TestOutboxCommand(runId, 'fail'))
          await deadLettered
          await drain()
        })

        it('should not deliver the event', () => {
          expect(receivedFrom(runId)).toHaveLength(0)
        })

        describe('and its dead letter is moved back to the queue', () => {
          beforeAll(async () => {
            redrivenRunIds.add(runId)
            const eventReceived = waitForEvent(runId)
            await postgres.query(redriveSql(OUTBOX_SCHEMA), [queueName])
            await eventReceived
          })

          it('should handle it again', () => {
            expect(receivedFrom(runId)).toHaveLength(1)
          })
        })
      })

      describe('and a message is delivered twice', () => {
        const runId = randomUUID()

        beforeAll(async () => {
          const messageId = randomUUID()
          const command = new TestOutboxCommand(runId, 'publish')
          await bus.send(command, { messageId })
          await bus.send(command, { messageId })
          await drain()
        })

        it('should handle it once', () => {
          expect(handledRunIds.filter(id => id === runId)).toHaveLength(1)
          expect(receivedFrom(runId)).toHaveLength(1)
        })
      })

      describe('and a message is sent with a delay', () => {
        const delay = 500
        let elapsed: number

        beforeAll(async () => {
          const runId = randomUUID()
          const eventReceived = waitForEvent(runId)
          const sentAt = Date.now()
          await bus.send(new TestOutboxCommand(runId, 'publish'), {
            deliverAfter: delay
          })
          await eventReceived
          elapsed = Date.now() - sentAt
        })

        it('should deliver it once the delay has passed', () => {
          expect(elapsed).toBeGreaterThanOrEqual(delay)
        })
      })
    })

    describe('with withOutbox(), and a copy arrives while the first is still being handled', () => {
      const runId = randomUUID()
      const settled = new EventEmitter()
      let arrivals = 0
      let handlerCalls = 0
      let heldSecondCopy = false
      let bus: BusInstance

      /**
       * Resolves once another transaction is waiting on a lock to record a message in this schema's inbox, which is
       * the second copy waiting for the first copy's transaction to end
       */
      const secondCopyWaitingOnInbox = async (): Promise<void> => {
        while (true) {
          const { rowCount } = await postgres.query(
            "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like $1;",
            [`%"${OVERLAP_SCHEMA}"."inbox"%`]
          )
          if (rowCount) {
            return
          }
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }

      beforeAll(async () => {
        const bothSettled = new Promise<void>(resolve => {
          let count = 0
          settled.on('settled', () => {
            if (++count === 2) {
              resolve()
            }
          })
        })
        const outboxConfiguration = { connection, schemaName: OVERLAP_SCHEMA }
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withMessageTypes(messageTypes)
          .withTransport(
            new PostgresTransport({
              ...outboxConfiguration,
              queueName: 'transport-outbox-overlap',
              // The first copy is still being handled when its visibility timeout ends, so it's received again
              visibilityTimeoutMs: 300,
              pollIntervalMs: 50
            })
          )
          .withPersistence(new PostgresPersistence(outboxConfiguration))
          .withOutbox()
          .withConcurrency(2)
          .withMaxLeaseRenewal(0)
          .withAutoProvision()
          .withMiddleware({
            incoming: async (_, next) => {
              arrivals++
              try {
                await next()
              } finally {
                settled.emit('settled')
              }
            }
          })
          .withHandler(
            handlerFor(TestOutboxCommand, async () => {
              handlerCalls++
              // Holds the inbox row until the second copy has arrived and is waiting on it
              await secondCopyWaitingOnInbox()
              heldSecondCopy = true
            })
          )
          .build()
        await bus.initialize()
        await bus.start()
        await bus.send(new TestOutboxCommand(runId, 'hold'))
        await bothSettled
      })

      afterAll(async () => bus.dispose())

      it('should receive both copies', () => {
        expect(arrivals).toEqual(2)
      })

      it("should hold the second copy on the first copy's inbox row", () => {
        expect(heldSecondCopy).toEqual(true)
      })

      it('should run the handler once', () => {
        expect(handlerCalls).toEqual(1)
      })
    })
  })

  describe('when an instance that has no handler for a new message reads it before one that does', () => {
    const queueName = 'transport-rolling-deployment'
    const handledRunIds: string[] = []
    const runId = randomUUID()
    let oldInstance: BusInstance
    let newInstance: BusInstance

    const configureInstance = (events: EventEmitter) =>
      Bus.configure()
        .withLogger(silentLogger)
        .withMessageTypes(messageTypes)
        .withTransport(
          new PostgresTransport({
            connection,
            schemaName: RECEIVING_SCHEMA,
            queueName,
            pollIntervalMs: 50
          })
        )
        .withAutoProvision()
        .withRecoverability(({ failedAttempts }) => {
          events.emit('failed')
          return failedAttempts < 10 ? retry(20) : deadLetter()
        })
        .withHandler(handlerFor(TestOutboxCommand, async () => undefined))

    beforeAll(async () => {
      const oldEvents = new EventEmitter()
      const newEvents = new EventEmitter()
      oldInstance = configureInstance(oldEvents).build()
      newInstance = configureInstance(newEvents)
        .withHandler(
          handlerFor(TestOutboxEvent, async event => {
            handledRunIds.push(event.runId)
            newEvents.emit('handled')
          })
        )
        .build()
      await oldInstance.initialize()
      // Provisions the subscription to the new message before the new instance starts, as a deployment does
      await newInstance.initialize()
      await oldInstance.start()

      const failedOnOldInstance = once(oldEvents, 'failed')
      await newInstance.publish(new TestOutboxEvent(runId, 'publish'))
      await failedOnOldInstance
      // Replaced, as in a deployment, so the test doesn't depend on which instance reads each retry. Stopping waits for
      // the message to be returned.
      await oldInstance.stop()

      const handled = once(newEvents, 'handled')
      await newInstance.start()
      await handled
    })

    afterAll(async () => {
      await oldInstance.dispose()
      await newInstance.dispose()
    })

    it('should handle the message once on the new instance', () => {
      expect(handledRunIds).toEqual([runId])
    })

    it('should not dead-letter it', async () => {
      const { rowCount } = await postgres.query(
        `select 1 from "${RECEIVING_SCHEMA}".transport_dead_letters where queue = $1;`,
        [queueName]
      )
      expect(rowCount).toEqual(0)
    })
  })

  describe('when a constraint refuses a message', () => {
    const value = randomUUID()
    const errors: unknown[] = []

    beforeAll(async () => {
      const queueName = 'refusing'
      const sut = new PostgresTransport({
        queueName,
        schemaName: REFUSING_SCHEMA,
        connection
      })
      const bus = Bus.configure()
        .withLogger(silentLogger)
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withHandler(handlerFor(TestCommand, () => undefined))
        .withAutoProvision()
        .build()
      await bus.initialize()
      await postgres.query(
        `alter table "${REFUSING_SCHEMA}".transport_messages
         add constraint refused check (body not like '%${value}%')`
      )
      const command = new TestCommand(value, new Date())
      for (const send of [
        async () => bus.send(command),
        async () => sut.sendToAddress(queueName, command)
      ]) {
        await send().catch((error: unknown) => errors.push(error))
      }
      await bus.dispose()
    })

    it('should name the constraint and table, without quoting the message', () => {
      expect(errors).toHaveLength(2)
      errors.forEach(error => {
        const serialized = JSON.stringify(serializeError(error))
        expect(serialized).toContain('"constraint":"refused"')
        expect(serialized).toContain('"table":"transport_messages"')
        expect(serialized).not.toContain(value)
      })
    })
  })

  describe('when the idle connections of its pool are terminated', () => {
    const applicationName = 'bus-postgres-transport-lost-connections'
    const events = new EventEmitter()
    const handled: (string | undefined)[] = []
    let bus: BusInstance
    const logged: string[] = []
    let terminated: number | null

    beforeAll(async () => {
      events.on('warn', (message: string) => logged.push(message))
      const logger = Mock.ofType<Logger>()
      logger
        .setup(l => l.warn(It.isAny(), It.isAny()))
        .callback((message: string) => events.emit('warn', message))
      const sut = new PostgresTransport({
        queueName: 'lost-connections',
        schemaName: RECEIVING_SCHEMA,
        connection: { ...connection, application_name: applicationName },
        // Long, so the pool's connections stay idle unless a message is sent
        pollIntervalMs: 60_000
      })
      bus = Bus.configure()
        .withLogger(() => logger.object)
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withHandler(
          handlerFor(TestCommand, ({ value }) => {
            handled.push(value)
            events.emit('handled')
          })
        )
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.start()

      const send = async (value: string) => {
        const received = once(events, 'handled')
        await bus.send(new TestCommand(value, new Date()))
        await received
      }
      await send('before')
      // The worker only waits again once it has deleted the message and claimed again, so then none of its queries
      // are in flight
      const { waiters } = sut as unknown as { waiters: unknown[] }
      while (!waiters.length) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      // Only this transport's idle pool connections, not the one it listens on
      ;({ rowCount: terminated } = await postgres.query(
        `select pg_terminate_backend(pid) from pg_stat_activity
         where application_name = $1 and state = 'idle' and query not like 'LISTEN%';`,
        [applicationName]
      ))
      // The pool may have several, and each is only dropped once its error is read
      while (logged.length < terminated!) {
        await once(events, 'warn')
      }

      await send('after')
    })

    afterAll(async () => bus.dispose())

    it('should have terminated a connection', () => {
      expect(terminated).toBeGreaterThan(0)
    })

    it('should log a warning', () => {
      expect(logged[0]).toEqual(
        'Lost an idle connection to Postgres. The pool connects again when one is needed.'
      )
    })

    it('should keep handling messages', () => {
      expect(handled).toEqual(['before', 'after'])
    })
  })
})
