import {
  Bus,
  BusInstance,
  deadLetter,
  defineWorkflow,
  handlerFor,
  InMemoryQueue,
  Logger,
  MessageNotSendable,
  serializeError,
  WorkflowState
} from '@node-ts/bus-core'
import {
  defineCommand,
  defineEvent,
  MessageAttributes
} from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresConfiguration } from './postgres-configuration'
import { PostgresPersistence } from './postgres-persistence'

const configuration: PostgresConfiguration = {
  connection: {
    connectionString:
      process.env.POSTGRES_URL ||
      'postgres://postgres:password@localhost:6432/postgres'
  },
  schemaName: 'unstorable_text'
}

type TakeOrder = { orderId: string }
const TakeOrder = defineCommand('@node-ts/bus-postgres/take-order')<TakeOrder>()
type OrderTaken = { orderId: string }
const OrderTaken = defineEvent(
  '@node-ts/bus-postgres/order-taken'
)<OrderTaken>()
type StartOrder = { orderId: string }
const StartOrder = defineCommand(
  '@node-ts/bus-postgres/start-order'
)<StartOrder>()

class OrderState extends WorkflowState {
  static readonly NAME = '@node-ts/bus-postgres/unstorable-order-state'
  readonly $name = OrderState.NAME
  orderId: string
}

const NUL = '\0'
const HALF_A_PAIR = '\ud83d'

describe('PostgresPersistence', () => {
  const policyErrors = new Map<string, unknown>()
  const taken: [string, MessageAttributes][] = []
  const queue = new InMemoryQueue({ receiveTimeoutMs: 100 })
  let pool: Pool
  let bus: BusInstance

  beforeAll(async () => {
    pool = new Pool(configuration.connection)
    await pool.query(
      `drop schema if exists "${configuration.schemaName}" cascade`
    )
    bus = Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(queue)
      .withPersistence(new PostgresPersistence(configuration))
      .withOutbox()
      .withRecoverability(({ message, error }) => {
        policyErrors.set((message as unknown as TakeOrder).orderId, error)
        return deadLetter()
      })
      .withHandler(
        handlerFor(TakeOrder, async ({ orderId }, _attributes, ctx) =>
          ctx.publish(OrderTaken({ orderId }))
        )
      )
      .withHandler(
        handlerFor(OrderTaken, ({ orderId }, attributes) => {
          taken.push([orderId, attributes])
        })
      )
      .withWorkflow(
        defineWorkflow(OrderState).startedBy(StartOrder, ({ orderId }) => ({
          orderId
        }))
      )
      .withAutoProvision()
      .build()
    await bus.initialize()
    await bus.start()
  })

  afterAll(async () => {
    await bus.dispose()
    await pool.query(
      `drop schema if exists "${configuration.schemaName}" cascade`
    )
    await pool.end()
  })

  describe.each([
    { name: 'a NUL', text: `recognisable${NUL}` },
    { name: 'half a surrogate pair', text: `recognisable${HALF_A_PAIR}` }
  ])('when a sender puts $name in an attribute', ({ text }) => {
    describe.each<[string, Partial<MessageAttributes>]>([
      ['correlationId', { correlationId: text }],
      ['sticky attribute "tenant"', { stickyAttributes: { tenant: text } }],
      [
        'sticky attribute "tenants"',
        { stickyAttributes: { tenants: [{ [text]: 1 }] as never } }
      ]
    ])(
      'and a handler sends a message that copies the %s',
      (name, attributes) => {
        const orderId = randomUUID()
        const nextOrderId = randomUUID()
        let deadLettered: string[]

        beforeAll(async () => {
          await bus.send(TakeOrder({ orderId }), attributes)
          await bus.send(TakeOrder({ orderId: nextOrderId }))
          await queue.idle()
          deadLettered = queue.deadLetterQueue.map(
            ({ domainMessage }) =>
              (domainMessage as unknown as TakeOrder).orderId
          )
        })

        it('should fail it with MessageNotSendable, which names the attribute', () => {
          const error = policyErrors.get(orderId)
          expect(error).toBeInstanceOf(MessageNotSendable)
          expect((error as Error).message).toContain(name)
          expect(deadLettered).toContain(orderId)
        })

        it('should not have the value in the error', () => {
          expect(
            JSON.stringify(serializeError(policyErrors.get(orderId)))
          ).not.toContain('recognisable')
        })

        it('should send nothing for it, and handle the next message', () => {
          const orderIds = taken.map(([id]) => id)
          expect(orderIds).not.toContain(orderId)
          expect(orderIds).toContain(nextOrderId)
        })
      }
    )
  })

  describe('when a sender puts a NUL in the messageId', () => {
    const orderId = randomUUID()
    const nextOrderId = randomUUID()

    beforeAll(async () => {
      await bus.send(TakeOrder({ orderId }), { messageId: `a${NUL}b` })
      await bus.send(TakeOrder({ orderId: nextOrderId }))
      await queue.idle()
    })

    it('should fail it, and handle the next message', () => {
      expect(policyErrors.has(orderId)).toEqual(true)
      expect(taken.map(([id]) => id)).toContain(nextOrderId)
    })
  })

  describe('when a message holds text that only looks like an escape', () => {
    const orderId = randomUUID()
    const tenant = String.raw`C:\u0000 and \\ud83d and 😀`

    beforeAll(async () => {
      await bus.send(TakeOrder({ orderId }), { stickyAttributes: { tenant } })
      await queue.idle()
    })

    it('should send it unchanged', () => {
      const [, attributes] = taken.find(([id]) => id === orderId)!
      expect(attributes.stickyAttributes).toEqual({ tenant })
    })
  })

  describe('when a delayed message, or one of a transaction(), has a body it cannot store', () => {
    const errors: unknown[] = []

    beforeAll(async () => {
      const message = OrderTaken({ orderId: `recognisable${NUL}` })
      for (const send of [
        // Long enough to still be due later when the bus checks, or it would be sent straight away
        async () => bus.publish(message, { deliverAfter: 60_000 }),
        async () => bus.transaction(async ctx => ctx.publish(message))
      ]) {
        try {
          await send()
        } catch (error) {
          errors.push(error)
        }
      }
    })

    it('should reject with MessageNotSendable', () => {
      expect(errors).toHaveLength(2)
      errors.forEach(error => {
        expect(error).toBeInstanceOf(MessageNotSendable)
        expect((error as Error).message).toContain('body')
      })
    })
  })

  describe('when a constraint refuses an outgoing message or workflow state', () => {
    const sentId = `refused-${randomUUID()}`
    const savedId = `refused-${randomUUID()}`
    const stateTable = 'node-tsbus-postgresunstorable-order-state'

    beforeAll(async () => {
      for (const [table, column] of [
        ['outgoing_messages', 'message'],
        [stateTable, 'data']
      ]) {
        await pool.query(
          `alter table "${configuration.schemaName}"."${table}"
           add constraint "${table}_refused" check (${column}->>'orderId' not like 'refused-%')`
        )
      }
      await bus.send(TakeOrder({ orderId: sentId }))
      await bus.send(StartOrder({ orderId: savedId }))
      await queue.idle()
    })

    it.each([
      ['message', sentId, 'outgoing_messages'],
      ['state', savedId, stateTable]
    ])(
      'should name the constraint and table that refused the %s, without quoting it',
      (_, orderId, table) => {
        const error = JSON.stringify(serializeError(policyErrors.get(orderId)))
        expect(error).toContain(`"constraint":"${table}_refused"`)
        expect(error).toContain(`"table":"${table}"`)
        // Postgres shortens the values it quotes, so the id alone may not be there
        expect(error).not.toContain('Failing row contains')
        expect(error).not.toContain(orderId)
      }
    )
  })

  describe('when workflow state holds text it cannot store', () => {
    const orderId = `recognisable${NUL}`

    beforeAll(async () => {
      await bus.send(StartOrder({ orderId }))
      await queue.idle()
    })

    it('should fail the message without quoting the state in the error', () => {
      const error = policyErrors.get(orderId)
      expect(error).toBeDefined()
      expect(JSON.stringify(serializeError(error))).not.toContain(
        'recognisable'
      )
    })
  })
})
