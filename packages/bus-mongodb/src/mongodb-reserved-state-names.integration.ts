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
import { MongoClient } from 'mongodb'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connection =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'

/**
 * Nothing listens on it, so a bus that connects before it checks its state names fails with another error
 */
const unreachable =
  'mongodb://127.0.0.1:1/none?directConnection=true&serverSelectionTimeoutMS=200'

const databaseName = 'reserved_state_names'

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
        new MongodbPersistence({ connection: unreachable, databaseName })
      )
      .withWorkflow(workflowOf(stateName))
  ).then(
    () => undefined,
    (error: unknown) => error
  )

describe('MongodbPersistence', () => {
  let client: MongoClient

  beforeAll(async () => {
    client = await new MongoClient(connection).connect()
    await client.db(databaseName).dropDatabase()
  })

  afterAll(async () => {
    await client.db(databaseName).dropDatabase()
    await client.close()
  })

  describe.each(operations)(
    'when a bus is %s with a workflow state named like one of its own collections',
    (_, run) => {
      it.each([
        ['inbox', 'inbox'],
        ['/In box', 'inbox'],
        ['OutgoingMessages', 'outgoingmessages']
      ])(
        'should refuse %s, naming the state, the collection and the fix',
        async (stateName, collectionName) => {
          const error = await refusalOf(stateName, run)
          expect(error).toBeInstanceOf(WorkflowStateNameReserved)
          expect(error).toMatchObject({
            message: `Workflow state ${stateName} can't be stored as ${databaseName}.${collectionName}, a name that's reserved for MongodbPersistence`,
            help: expect.stringContaining('another $name') as string
          })
        }
      )
    }
  )

  describe('when it has provisioned a database', () => {
    let collectionNames: string[]

    beforeAll(async () => {
      const bus = configureBus()
        .withPersistence(new MongodbPersistence({ connection, databaseName }))
        .build()
      await bus.provision()
      await bus.dispose()
      const collections = await client
        .db(databaseName)
        .listCollections()
        .toArray()
      collectionNames = collections.map(({ name }) => name)
    })

    it('should refuse a state named like any collection it created', async () => {
      // As it is, in another case and with characters that are removed
      const stateNames = collectionNames.flatMap(name => [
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
      expect(collectionNames).toContain('inbox')
      expect(refused).toEqual(stateNames)
    })
  })

  describe('when workflow states have names that only look like its own collections', () => {
    const stateNames = [
      'my-app/inbox',
      'my-app/outgoingmessages',
      'inboxes',
      'in-box',
      'outgoing_messages',
      'transport_messages'
    ]
    const instances = stateNames.flatMap(name => [`${name} 1`, `${name} 2`])
    const finished: string[] = []

    beforeAll(async () => {
      const queue = new InMemoryQueue({ receiveTimeoutMs: 50 })
      const bus = configureBus()
        .withPersistence(new MongodbPersistence({ connection, databaseName }))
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
