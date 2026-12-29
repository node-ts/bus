import {
  Bus,
  BusConfiguration,
  defineWorkflow,
  InMemoryQueue,
  Logger,
  WorkflowState,
  WorkflowStateNameReserved
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'

const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}

/**
 * Nothing listens on it, so a bus that connects before it checks its state names fails with another error
 */
const unreachable = { connectionString: 'postgres://postgres@127.0.0.1:1/none' }

const schemaName = 'reserved_state_names'

const configureBus = () =>
  Bus.configure().withLogger(() => Mock.ofType<Logger>().object)

const startOrder = (stateName: string) =>
  defineCommand(`test/start/${stateName}`)<{ id: string }>()
const finishOrder = (stateName: string) =>
  defineCommand(`test/finish/${stateName}`)<{ id: string }>()

const workflowOf = (stateName: string, onFinished?: (id: string) => void) => {
  class OrderState extends WorkflowState {
    readonly $name = stateName
    orderId!: string
  }
  return defineWorkflow(OrderState)
    .startedBy(startOrder(stateName), ({ id }) => ({ orderId: id }))
    .when(
      finishOrder(stateName),
      { lookup: ({ id }) => id, mapsTo: 'orderId' },
      ({ id }, _state, ctx) => {
        onFinished?.(`${stateName} ${id}`)
        return ctx.complete()
      }
    )
}

const operations: [
  string,
  (configuration: BusConfiguration) => Promise<unknown>
][] = [
  ['provisioned', async bus => bus.build().provision()],
  [
    'provisioned as a dry run',
    async bus => bus.build().provision({ dryRun: true })
  ],
  ['initialized', async bus => bus.build().initialize()],
  [
    'initialized without verifying resources',
    async bus => bus.withResourceVerification(false).build().initialize()
  ]
]

/**
 * What a bus with a workflow state of this name throws, without a database it can reach
 */
const refusalOf = async (
  stateName: string,
  run: (configuration: BusConfiguration) => Promise<unknown>
): Promise<unknown> =>
  run(
    configureBus()
      .withPersistence(
        new PostgresPersistence({ connection: unreachable, schemaName })
      )
      .withWorkflow(workflowOf(stateName))
  ).then(
    () => undefined,
    (error: unknown) => error
  )

describe('PostgresPersistence', () => {
  let postgres: Pool

  beforeAll(async () => {
    postgres = new Pool(connection)
    await postgres.query(`drop schema if exists ${schemaName} cascade`)
  })

  afterAll(async () => {
    await postgres.query(`drop schema if exists ${schemaName} cascade`)
    await postgres.end()
  })

  describe.each(operations)(
    'when a bus is %s with a workflow state named like one of its own tables',
    (_, run) => {
      it.each([
        ['inbox', 'inbox', 'PostgresPersistence'],
        ['/In box', 'inbox', 'PostgresPersistence'],
        ['Outgoing_Messages', 'outgoing_messages', 'PostgresPersistence'],
        ['@transport_queues', 'transport_queues', 'PostgresTransport']
      ])(
        'should refuse %s, naming the state, the table and the fix',
        async (stateName, tableName, reservedFor) => {
          const error = await refusalOf(stateName, run)
          expect(error).toBeInstanceOf(WorkflowStateNameReserved)
          expect(error).toMatchObject({
            message: `Workflow state ${stateName} can't be stored as "${schemaName}"."${tableName}", a name that's reserved for ${reservedFor}`,
            help: expect.stringContaining('another $name') as string
          })
        }
      )
    }
  )

  describe('when a persistence and a transport have provisioned the same schema', () => {
    let relationNames: string[]

    beforeAll(async () => {
      const bus = configureBus()
        .withPersistence(new PostgresPersistence({ connection, schemaName }))
        .withTransport(
          new PostgresTransport({ connection, schemaName, queueName: 'orders' })
        )
        .build()
      await bus.provision()
      await bus.dispose()
      const { rows } = await postgres.query<{ relname: string }>(
        'select relname from pg_class where relnamespace = $1::regnamespace',
        [schemaName]
      )
      relationNames = rows.map(({ relname }) => relname)
    })

    // Fails when a table or index is added to either without reserving its name
    it('should refuse a state named like any table, index or constraint they created', async () => {
      // As it is, in another case and with characters that are removed
      const stateNames = relationNames.flatMap(name => [
        name,
        name.toUpperCase(),
        `@/${name} `
      ])
      const refused: string[] = []
      for (const name of stateNames) {
        const error = await refusalOf(name, async bus =>
          bus.build().provision({ dryRun: true })
        )
        if (error instanceof WorkflowStateNameReserved) {
          refused.push(name)
        }
      }
      expect(relationNames).toContain('transport_dead_letters_pkey')
      expect(refused).toEqual(stateNames)
    })
  })

  describe('when workflow states have names that only look like its own tables', () => {
    const stateNames = [
      'my-app/inbox',
      'my-app/outgoing_messages',
      'my-app/transport_messages',
      'inboxes',
      '_inbox',
      'in-box',
      'OutgoingMessages',
      'TransportQueues',
      // Postgres cuts both off to the same 63 characters, so they share a table
      `my-app/inbox-${'x'.repeat(60)}-1`,
      `my-app/inbox-${'x'.repeat(60)}-2`
    ]
    const instances = stateNames.flatMap(name => [`${name} 1`, `${name} 2`])
    const finished: string[] = []

    beforeAll(async () => {
      const queue = new InMemoryQueue({ receiveTimeoutMs: 50 })
      const bus = configureBus()
        .withPersistence(new PostgresPersistence({ connection, schemaName }))
        .withTransport(queue)
        .withWorkflow(
          ...stateNames.map(name => workflowOf(name, id => finished.push(id)))
        )
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.start()
      for (const create of [startOrder, finishOrder]) {
        for (const name of stateNames) {
          await bus.send(create(name)({ id: '1' }))
          await bus.send(create(name)({ id: '2' }))
        }
        await queue.idle()
      }
      await bus.dispose()
    })

    it('should store and finish every instance of each', () => {
      expect(finished.sort()).toEqual(instances.sort())
    })
  })
})
