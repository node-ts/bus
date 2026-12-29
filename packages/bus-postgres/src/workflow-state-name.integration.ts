import {
  Bus,
  Logger,
  Workflow,
  WorkflowMapper,
  WorkflowState,
  WorkflowStateNameNotField,
  defineWorkflow
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'

jest.setTimeout(20_000)

const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}
const SCHEMA = 'workflow_state_name'
const STATE_NAME = 'named-state'

const StartOrder = defineCommand('test/start-order')<{ orderId: string }>()
const FinishOrder = defineCommand('test/finish-order')<{ orderId: string }>()

abstract class OrderState extends WorkflowState {
  orderId!: string
}

class GetterState extends OrderState {
  get $name() {
    return STATE_NAME
  }
}

class ConstructorAssignedState extends OrderState {
  readonly $name: string
  constructor() {
    super()
    this.$name = STATE_NAME
  }
}

type OrderStateType = new () => OrderState
const byOrderId = {
  lookup: ({ orderId }: { orderId: string }) => orderId,
  mapsTo: 'orderId'
} as const
const finished = new EventEmitter()

const functionWorkflow = (stateType: OrderStateType) =>
  defineWorkflow(stateType)
    .startedBy(StartOrder, ({ orderId }) => ({ orderId }))
    .when(FinishOrder, byOrderId, ({ orderId }, _state, ctx) => {
      finished.emit(orderId)
      return ctx.complete()
    })

const classWorkflow = (stateType: OrderStateType) =>
  class TestOrderWorkflow extends Workflow<OrderState> {
    configureWorkflow(
      mapper: WorkflowMapper<OrderState, TestOrderWorkflow>
    ): void {
      mapper
        .withState(stateType)
        .startedBy(StartOrder, 'start')
        .when(FinishOrder, 'finish', byOrderId)
    }

    start({ orderId }: { orderId: string }) {
      return { orderId }
    }

    finish({ orderId }: { orderId: string }) {
      finished.emit(orderId)
      return this.completeWorkflow()
    }
  }

describe('PostgresPersistence', () => {
  describe.each([
    ['class', classWorkflow],
    ['function', functionWorkflow]
  ])('when a %s workflow', (_, workflowWith) => {
    let pool: Pool

    const createBus = (stateType: OrderStateType) =>
      Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new PostgresTransport({
            connection,
            schemaName: SCHEMA,
            queueName: 'orders',
            pollIntervalMs: 50
          })
        )
        .withPersistence(
          new PostgresPersistence({ connection, schemaName: SCHEMA })
        )
        .withAutoProvision()
        .withWorkflow(workflowWith(stateType))
        .build()

    beforeAll(async () => {
      pool = new Pool(connection)
      await pool.query(`drop schema if exists "${SCHEMA}" cascade`)
    })

    afterAll(async () => {
      await pool.query(`drop schema if exists "${SCHEMA}" cascade`)
      await pool.end()
    })

    describe('has a state that sets its $name in its constructor', () => {
      it('should find the state it started', async () => {
        const orderId = randomUUID()
        const sut = createBus(ConstructorAssignedState)
        await sut.initialize()
        await sut.start()
        const isFinished = once(finished, orderId)
        await sut.send(StartOrder({ orderId }))
        const isSaved = async () =>
          (await pool.query(`select from "${SCHEMA}"."${STATE_NAME}"`))
            .rowCount === 1
        while (!(await isSaved())) {
          // Queries until the workflow has started
        }
        await sut.send(FinishOrder({ orderId }))
        await expect(isFinished).resolves.toBeDefined()
        await sut.dispose()
      })
    })

    describe('has a state whose $name is a getter, with a message in its queue', () => {
      let error: unknown
      let queued: { deliveries: number }[]

      beforeAll(async () => {
        const sender = createBus(ConstructorAssignedState)
        await sender.initialize()
        await sender.send(FinishOrder({ orderId: randomUUID() }))
        await sender.dispose()

        try {
          const sut = createBus(GetterState)
          await sut
            .initialize()
            .then(async () => sut.start())
            .finally(async () => sut.dispose())
        } catch (e) {
          error = e
        }
        queued = (
          await pool.query<{ deliveries: number }>(
            `select deliveries from "${SCHEMA}"."transport_messages"`
          )
        ).rows
      })

      it('should throw WorkflowStateNameNotField', () => {
        expect(error).toBeInstanceOf(WorkflowStateNameNotField)
      })

      it('should leave the message in the queue', () => {
        expect(queued).toEqual([{ deliveries: 0 }])
      })
    })
  })
})
