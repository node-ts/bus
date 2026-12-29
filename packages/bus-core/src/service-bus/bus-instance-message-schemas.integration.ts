import {
  Command,
  defineCommand,
  defineEvent,
  Message,
  MessageOf,
  MessageSchemaMismatch,
  MessageTypes,
  StandardSchema
} from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { inspect } from 'node:util'
import { z } from 'zod'
import {
  Handler,
  HandlerContext,
  HandlerDispatchRejected,
  handlerFor,
  MessageSchemaConflict
} from '../handler'
import { RequestedSettlement } from '../middleware'
import { ReceivedMessageNotSendable } from '../outgoing-message'
import {
  causedBy,
  deadLetter,
  defaultRecoverability,
  FAILURE_HEADER,
  MessageHandlingFailure,
  RecoverabilityPolicy,
  retry
} from '../recoverability'
import { ReceivedMessageSchemaMismatch } from '../serialization'
import { JsonInMemoryQueue, messageTypesFor, RecordingLogger } from '../test'
import { OrderInput, SCHEMA_LIBRARIES } from '../test/schema-libraries'
import { InMemoryMessage, InMemoryQueue, TransportMessage } from '../transport'
import { defineWorkflow, InMemoryPersistence, WorkflowState } from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

jest.setTimeout(20_000)

const PLACED_AT = '2026-01-01T00:00:00.000Z'

const orderData = (overrides: Partial<OrderInput> = {}): OrderInput => ({
  orderId: 'order-1',
  quantity: 1,
  kind: 'card',
  doubled: 1,
  counts: { apples: 1 },
  placedAt: PLACED_AT,
  ...overrides
})

/** What the handlers of `orderData()` get */
const receivedOrder = {
  ...orderData(),
  doubled: 2,
  placedAt: new Date(PLACED_AT)
}

const [{ order: orderSchema }] = SCHEMA_LIBRARIES

const PlaceOrder = defineCommand('@node-ts/bus-core/schema-place-order', {
  version: 3
})(orderSchema)

const Fulfil = defineCommand('@node-ts/bus-core/schema-fulfil')<{
  orderId: string
}>()

/** A message of a definition with other fields than its schema takes, as an application written in another language sends it */
const unchecked = ({ NAME }: { NAME: string }, fields: object): Message => ({
  ...fields,
  $name: NAME,
  $version: 0
})

const failureTextOf = ({ raw }: TransportMessage<InMemoryMessage>): string =>
  String(raw.headers[FAILURE_HEADER])

const startBus = async (configuration: BusConfiguration) => {
  const bus = configuration.build()
  await bus.initialize()
  await bus.start()
  return bus
}

/** Without the default policy's delays, so a message that's retried by mistake fails its tests quickly */
const retryTwice: RecoverabilityPolicy = ({ failedAttempts }) =>
  failedAttempts < 3 ? retry(0) : deadLetter()

const configureBus = (
  queue: InMemoryQueue,
  logger = new RecordingLogger()
): BusConfiguration =>
  Bus.configure()
    .withLogger(logger.factory)
    .withTransport(queue)
    .withRecoverability(retryTwice)

const neverSettles = (): void => undefined

const catchError = (action: () => unknown): unknown => {
  try {
    action()
  } catch (error) {
    return error
  }
  return undefined
}

describe('BusInstance message schemas', () => {
  const unhandledRejections: unknown[] = []
  const onUnhandledRejection = (error: unknown) =>
    void unhandledRejections.push(error)

  beforeAll(() => process.on('unhandledRejection', onUnhandledRejection))
  afterAll(() => process.off('unhandledRejection', onUnhandledRejection))

  describe.each(SCHEMA_LIBRARIES)(
    'when messages are declared with $library',
    ({ library, order, strict, throwing }) => {
      const Order = defineCommand(`@node-ts/bus-core/order-${library}`)(order)
      const Strict = defineCommand(`@node-ts/bus-core/strict-${library}`)(
        strict
      )
      const Throwing = defineCommand(`@node-ts/bus-core/throwing-${library}`)(
        throwing
      )
      const secret = `secret${randomUUID().replaceAll('-', '')}`
      const received: object[] = []
      let policyCalls = 0
      const queue = new JsonInMemoryQueue()
      const logger = new RecordingLogger()
      const invalid = {
        value: orderData({ quantity: secret as unknown as number }),
        choice: orderData({ kind: secret as 'card' }),
        date: orderData({ placedAt: secret }),
        recordKey: orderData({
          counts: { [secret]: secret as unknown as number }
        })
      }
      const errors: unknown[] = []

      beforeAll(async () => {
        const bus = await startBus(
          configureBus(queue, logger)
            .withRecoverability(failure => {
              policyCalls++
              return retryTwice(failure)
            })
            .withHandler(
              handlerFor(Order, message => void received.push(message)),
              handlerFor(Strict, message => void received.push(message)),
              handlerFor(Throwing, message => void received.push(message))
            )
        )
        await bus.send(Order(orderData()))
        await bus.send(Strict({ orderId: 'order-1' }))
        for (const fields of Object.values(invalid)) {
          await bus.send(unchecked(Order, fields))
          errors.push(catchError(() => Order(fields)))
        }
        const unknownKey = { orderId: 'order-1', [secret]: 1 }
        await bus.send(unchecked(Strict, unknownKey))
        errors.push(catchError(() => Strict(unknownKey)))
        await bus.send(unchecked(Throwing, { amount: secret }))
        errors.push(catchError(() => Throwing({ amount: secret })))
        await bus.send(Throwing({ amount: '5' }))
        await queue.idle()
        await bus.dispose()
      })

      it('should give handlers the output of the schema', () => {
        expect(received).toEqual([
          { ...receivedOrder, $name: Order.NAME, $version: 0 },
          { orderId: 'order-1', $name: Strict.NAME, $version: 0 },
          { amount: 5n, $name: Throwing.NAME, $version: 0 }
        ])
      })

      it('should dead-letter each invalid message on its first failure', () => {
        expect(queue.deadLetterQueue).toHaveLength(6)
        queue.deadLetterQueue.forEach(({ raw }) =>
          expect(raw.failedAttempts).toEqual(0)
        )
      })

      it('should keep the dead letters as they arrived', () => {
        expect(queue.deadLetterQueue[0].domainMessage).toEqual(
          unchecked(Order, invalid.value)
        )
      })

      it('should not ask the recoverability policy', () => {
        expect(policyCalls).toEqual(0)
      })

      it('should say how many issues there are', () => {
        const failures = queue.deadLetterQueue.map(failureTextOf)
        failures
          .slice(0, 4)
          .forEach(failure =>
            expect(failure).toContain(
              `"${Order.NAME} doesn't match its schema: 1 issue"`
            )
          )
        expect(failures[4]).toContain(
          `"${Strict.NAME} doesn't match its schema: 1 issue"`
        )
        expect(failures[5]).toContain(
          `${Throwing.NAME} doesn't match its schema: its schema`
        )
      })

      it('should throw the same when they are created', () => {
        expect(errors).toHaveLength(6)
        errors.forEach(error =>
          expect(error).toBeInstanceOf(MessageSchemaMismatch)
        )
        expect(errors[0]).toMatchObject({
          message: `${Order.NAME} doesn't match its schema: 1 issue`,
          messageName: Order.NAME,
          issueCount: 1
        })
      })

      it('should not put values, or keys the sender chose, in failures, logs or errors', () => {
        queue.deadLetterQueue.forEach(message =>
          expect(failureTextOf(message)).not.toContain(secret)
        )
        expect(logger.logs).not.toEqual([])
        expect(logger.holding(secret)).toEqual([])
        expect(
          inspect(errors, { depth: null, showHidden: true })
        ).not.toContain(secret)
      })

      it('should not leave a rejection unhandled', async () => {
        await new Promise(setImmediate)
        expect(unhandledRejections).toEqual([])
      })
    }
  )

  describe('when a schema is asynchronous', () => {
    const Async = defineCommand('@node-ts/bus-core/async-schema')(
      z.object({ id: z.string().refine(async id => id !== 'taken') })
    )
    const queue = new JsonInMemoryQueue()
    const received: object[] = []
    const errors: unknown[] = []

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue).withHandler(
          handlerFor(Async, message => void received.push(message))
        )
      )
      for (const id of ['free', 'taken']) {
        await bus.send(unchecked(Async, { id }))
        errors.push(catchError(() => Async({ id })))
      }
      await queue.idle()
      await bus.dispose()
    })

    it('should dead-letter its messages, saying why', () => {
      expect(received).toEqual([])
      expect(queue.deadLetterQueue.map(failureTextOf)).toEqual([
        expect.stringContaining('its schema returned a promise'),
        expect.stringContaining('its schema returned a promise')
      ])
    })

    it('should throw when they are created', () => {
      expect(errors).toEqual([
        expect.any(MessageSchemaMismatch),
        expect.any(MessageSchemaMismatch)
      ])
    })

    it('should not leave a rejection unhandled', async () => {
      await new Promise(setImmediate)
      expect(unhandledRejections).toEqual([])
    })
  })

  describe.each(SCHEMA_LIBRARIES)(
    'when a check or transform of $library rejects',
    ({ library, rejecting }) => {
      const events = new EventEmitter()
      const Now = defineCommand(`@node-ts/bus-core/rejects-${library}`)(
        rejecting(async () => {
          throw new Error('Rejected')
        })
      )
      const Later = defineCommand(`@node-ts/bus-core/rejects-late-${library}`)(
        rejecting(async () => {
          await once(events, 'reject')
          throw new Error('Rejected later')
        })
      )

      beforeAll(async () => {
        const queue = new JsonInMemoryQueue()
        const bus = await startBus(
          configureBus(queue).withHandler(
            handlerFor(Now, () => undefined),
            handlerFor(Later, () => undefined)
          )
        )
        for (const Rejecting of [Now, Later]) {
          catchError(() => Rejecting({ id: '1' }))
          await bus.send(unchecked(Rejecting, { id: '1' }))
        }
        await queue.idle()
        await bus.dispose()
        events.emit('reject')
        await new Promise(setImmediate)
      })
      afterAll(() => unhandledRejections.splice(0))

      it('should not leave a rejection unhandled, which would end the process', () => {
        expect(unhandledRejections).toEqual([])
      })
    }
  )

  describe("when a schema's output has a then method", () => {
    const Thenable = defineCommand('@node-ts/bus-core/thenable')(
      z
        .object({ id: z.string() })
        .transform(({ id }) => ({ id, nested: 1, then: neverSettles }))
        // Its type would be taken for a class instance
        .transform((output): { id: string } => output)
    )
    const received: string[] = []

    beforeAll(async () => {
      const queue = new JsonInMemoryQueue()
      const events = new EventEmitter()
      const bus = await startBus(
        configureBus(queue).withHandler(
          handlerFor(Thenable, ({ id }) => {
            received.push(id)
            events.emit('received')
          })
        )
      )
      const handled = once(events, 'received', {
        signal: AbortSignal.timeout(2_000)
      })
      await bus.send(Thenable({ id: '1' }))
      await handled
      await bus.dispose()
    })

    it('should still give it to the handlers', () => {
      expect(received).toEqual(['1'])
    })
  })

  describe('when a handler sends the message it received', () => {
    const Plain = defineCommand('@node-ts/bus-core/schema-plain')<{
      attempt: number
    }>()
    const sends: Record<
      string,
      (order: MessageOf<typeof PlaceOrder>, ctx: HandlerContext) => unknown
    > = {
      send: async (order, ctx) => ctx.send(order, { deliverAfter: 1 }),
      publish: async (order, ctx) => ctx.publish(order),
      reply: async (order, ctx) => ctx.reply(order)
    }
    const queue = new JsonInMemoryQueue()
    const attempts: number[] = []
    const handled: string[] = []

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue)
          .withRecoverability(defaultRecoverability())
          .withHandler(
            handlerFor(PlaceOrder, async (order, _, ctx) => {
              handled.push(order.orderId)
              await sends[order.orderId](order, ctx)
            }),
            handlerFor(Plain, async (plain, _, ctx) => {
              attempts.push(plain.attempt)
              if (plain.attempt === 1) {
                plain.attempt++
                await ctx.send(plain)
              }
            })
          )
      )
      for (const orderId of Object.keys(sends)) {
        await bus.send(PlaceOrder(orderData({ orderId })))
      }
      await bus.send(Plain({ attempt: 1 }))
      await queue.idle()
      await bus.dispose()
    })

    it('should refuse it with the message and the fix, and not retry', () => {
      expect(handled).toEqual(['send', 'publish', 'reply'])
      expect(queue.deadLetterQueue).toHaveLength(3)
      queue.deadLetterQueue.map(failureTextOf).forEach(failure => {
        expect(failure).toContain(ReceivedMessageNotSendable.name)
        expect(failure).toContain(PlaceOrder.NAME)
      })
    })

    it('should send one without a schema', () => {
      expect(attempts).toEqual([1, 2])
    })
  })

  describe('when an invalid message has middleware, an inbox and several handlers', () => {
    const queue = new JsonInMemoryQueue()
    const calls: string[] = []
    const incoming: unknown[] = []

    class RecordingPersistence extends InMemoryPersistence {
      override async beginTransaction() {
        calls.push('transaction')
        return super.beginTransaction()
      }
    }

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue)
          .withPersistence(new RecordingPersistence())
          .withOutbox()
          .withMiddleware({
            incoming: async (context, next) => {
              incoming.push(context.message)
              try {
                await next()
              } catch (error) {
                incoming.push(error, context.requestedSettlement())
                throw error
              }
            },
            handler: async (_, next) => {
              calls.push('handler middleware')
              await next()
            }
          })
          .withHandler(
            handlerFor(PlaceOrder, () => void calls.push('handler')),
            handlerFor(PlaceOrder, () => void calls.push('handler'))
          )
      )
      await bus.send(unchecked(PlaceOrder, { orderId: 1, kind: 'card' }))
      await queue.idle()
      await bus.dispose()
    })

    it('should not begin its transaction, or run its handlers or their middleware', () => {
      expect(calls).toEqual([])
    })

    it('should give incoming middleware the message as it arrived, and then the rejection', () => {
      expect(incoming).toEqual([
        unchecked(PlaceOrder, { orderId: 1, kind: 'card' }),
        expect.any(ReceivedMessageSchemaMismatch),
        RequestedSettlement.Failed
      ])
      expect(incoming[1]).toMatchObject({
        messageName: PlaceOrder.NAME,
        issueCount: 5,
        help: expect.stringContaining('dead letter')
      })
    })
  })

  describe('when a message is handled more than once, or stored first', () => {
    const queue = new JsonInMemoryQueue()
    const received: MessageOf<typeof PlaceOrder>[] = []
    const failures: MessageHandlingFailure[] = []
    const events = new EventEmitter()

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue)
          .withPersistence(new InMemoryPersistence())
          .withOutbox()
          .withRecoverability(failure => {
            failures.push(failure)
            return retry(0)
          })
          .withHandler(
            handlerFor(PlaceOrder, async (order, _, ctx) => {
              received.push(order)
              if (received.length === 7) {
                events.emit('received')
              }
              if (order.orderId === 'retried' && failures.length < 2) {
                throw new Error('Not yet')
              }
              if (order.orderId === 'first') {
                const data = orderData({ orderId: 'from the outbox' })
                await ctx.send(PlaceOrder(data))
                await ctx.send(
                  PlaceOrder({ ...data, orderId: 'delayed in the outbox' }),
                  { deliverAfter: 50 }
                )
              }
            })
          )
      )
      const allReceived = once(events, 'received')
      await bus.send(PlaceOrder(orderData({ orderId: 'retried' })))
      await queue.idle()
      await bus.send(PlaceOrder(orderData({ orderId: 'delayed' })), {
        deliverAfter: 50
      })
      await bus.send(PlaceOrder(orderData({ orderId: 'first' })))
      await allReceived
      await queue.idle()
      await bus.dispose()
    })

    it('should apply the schema once each time it is received', () => {
      expect(received.map(({ orderId }) => orderId).sort()).toEqual([
        'delayed',
        'delayed in the outbox',
        'first',
        'from the outbox',
        'retried',
        'retried',
        'retried'
      ])
      received.forEach(order =>
        expect(order).toEqual({
          ...receivedOrder,
          orderId: order.orderId,
          $name: PlaceOrder.NAME,
          $version: 3
        })
      )
    })

    it('should give the recoverability policy the message as it arrived', () => {
      expect(failures).toHaveLength(2)
      expect(failures[0].message).toEqual(
        PlaceOrder(orderData({ orderId: 'retried' }))
      )
    })
  })

  describe('when handlers, a class handler, a container and middleware get a message', () => {
    const queue = new JsonInMemoryQueue()
    const messages: Record<string, unknown> = {}

    class PlaceOrderHandler implements Handler<MessageOf<typeof PlaceOrder>> {
      get messageType() {
        return PlaceOrder
      }
      handle(message: MessageOf<typeof PlaceOrder>) {
        messages.classHandler = message
      }
    }

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue)
          .withContainer({
            get: (handlerType, context) => {
              messages.container = context?.message
              return new handlerType()
            }
          })
          .withMiddleware({
            incoming: async ({ message }, next) => {
              messages.incoming = message
              await next()
            },
            handler: async ({ message, transportMessage }, next) => {
              messages.handler = message
              messages.transportMessage = transportMessage.domainMessage
              await next()
            },
            outgoing: async ({ message }, next) => {
              messages.outgoing = message
              await next()
            }
          })
          .withHandler(
            handlerFor(PlaceOrder, message => void (messages.first = message)),
            PlaceOrderHandler
          )
          .withCustomHandler(
            (message: object) => void (messages.custom = message),
            {
              resolveWith: () => true
            }
          )
      )
      await bus.send(PlaceOrder(orderData()))
      await queue.idle()
      await bus.dispose()
    })

    it('should give what handles it the same output', () => {
      expect(messages.first).toEqual({
        ...receivedOrder,
        $name: PlaceOrder.NAME,
        $version: 3
      })
      expect(messages.classHandler).toBe(messages.first)
      expect(messages.container).toBe(messages.first)
      expect(messages.handler).toBe(messages.first)
      expect(messages.custom).toBe(messages.first)
    })

    it('should give the rest the message as it was sent', () => {
      const sent = PlaceOrder(orderData())
      expect(messages.outgoing).toEqual(sent)
      expect(messages.incoming).toEqual(sent)
      expect(messages.transportMessage).toEqual(sent)
    })
  })

  describe('when a schema freezes its output, and the sender leaves out $version', () => {
    const Frozen = defineCommand('@node-ts/bus-core/frozen')(
      z.strictObject({ orderId: z.string() }).readonly()
    )
    const queue = new JsonInMemoryQueue()
    const received: object[] = []

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue).withHandler(
          handlerFor(Frozen, message => void received.push(message))
        )
      )
      await bus.send({ ...Frozen({ orderId: '1' }), $version: 7 })
      await queue.send({
        $name: Frozen.NAME,
        orderId: '2'
      } as unknown as Command)
      await queue.idle()
      await bus.dispose()
    })

    it('should give handlers the $name and $version that were received', () => {
      expect(received).toEqual([
        { orderId: '1', $name: Frozen.NAME, $version: 7 },
        { orderId: '2', $name: Frozen.NAME }
      ])
    })
  })

  describe('when a handler creates an invalid message', () => {
    const Start = defineCommand('@node-ts/bus-core/schema-start')<{
      isCaught: boolean
    }>()
    const queue = new JsonInMemoryQueue()
    const fulfilled: string[] = []
    const errors: unknown[] = []

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue)
          .withRecoverability(({ error }) => {
            errors.push(error)
            return deadLetter()
          })
          .withHandler(
            handlerFor(Start, async ({ isCaught }, _, ctx) => {
              await ctx.send(Fulfil({ orderId: isCaught ? 'kept' : 'dropped' }))
              try {
                await ctx.send(
                  PlaceOrder(orderData({ orderId: 1 as unknown as string }))
                )
              } catch (error) {
                if (!isCaught) {
                  throw error
                }
              }
            }),
            handlerFor(Fulfil, ({ orderId }) => void fulfilled.push(orderId)),
            handlerFor(PlaceOrder, () => undefined)
          )
      )
      await bus.send(Start({ isCaught: false }))
      await bus.send(Start({ isCaught: true }))
      await queue.idle()
      await bus.dispose()
    })

    it('should ask the recoverability policy, as for any error', () => {
      expect(errors).toEqual([expect.any(HandlerDispatchRejected)])
      expect(causedBy(errors[0], [MessageSchemaMismatch])).toEqual(true)
    })

    it('should drop what it sent before, unless it catches the error', () => {
      expect(fulfilled).toEqual(['kept'])
    })
  })

  describe('when a workflow handles, delays and replies with such messages', () => {
    const Paid = defineEvent('@node-ts/bus-core/schema-paid')(
      z.object({
        orderId: z.string().transform(id => id.toLowerCase()),
        paidAt: z.iso.datetime().transform(text => new Date(text))
      })
    )
    const TimedOut = defineCommand('@node-ts/bus-core/schema-timed-out')(
      z.object({ at: z.iso.datetime().transform(text => new Date(text)) })
    )
    class PaymentState extends WorkflowState {
      static NAME = '@node-ts/bus-core/schema-payment-state'
      $name = PaymentState.NAME
      orderId: string
      paidOn?: string
    }
    const queue = new JsonInMemoryQueue()
    const received: object[] = []
    const events = new EventEmitter()

    beforeAll(async () => {
      const workflow = defineWorkflow(PaymentState)
        .startedBy(PlaceOrder, async (order, _, ctx) => {
          received.push(order)
          await ctx.reply(Paid({ orderId: 'ORDER-1', paidAt: PLACED_AT }))
          return { orderId: order.orderId }
        })
        .when(
          Paid,
          { lookup: ({ orderId }) => orderId, mapsTo: 'orderId' },
          async (paid, _, ctx) => {
            received.push(paid)
            await ctx.send(TimedOut({ at: PLACED_AT }), { deliverAfter: 20 })
            return { paidOn: paid.paidAt.toISOString() }
          }
        )
        .when(TimedOut, (timedOut, state, ctx) => {
          received.push(timedOut, { ...state })
          events.emit('received')
          return ctx.complete()
        })
      const bus = await startBus(configureBus(queue).withWorkflow(workflow))
      const timedOut = once(events, 'received')
      await bus.send(PlaceOrder(orderData()))
      await timedOut
      await queue.idle()
      await bus.dispose()
    })

    it('should give its handlers and lookups the output', () => {
      const at = new Date(PLACED_AT)
      expect(received).toEqual([
        expect.objectContaining(receivedOrder),
        expect.objectContaining({ orderId: 'order-1', paidAt: at }),
        expect.objectContaining({ at }),
        expect.objectContaining({ orderId: 'order-1', paidOn: PLACED_AT })
      ])
    })
  })

  describe('when a bus has message types', () => {
    const staleTypes: MessageTypes = {
      messages: { [PlaceOrder.NAME]: 'PlaceOrder' },
      types: { PlaceOrder: { fields: { placedAt: 'Date' } } }
    }

    it.each([
      ['an entry that would restore its Date', [staleTypes]],
      ['no entry for it', [messageTypesFor(Fulfil)]]
    ])('should handle a message with %s', async (_, messageTypes) => {
      const queue = new JsonInMemoryQueue()
      const received: object[] = []
      const bus = await startBus(
        configureBus(queue)
          .withMessageTypes(...messageTypes)
          .withHandler(
            handlerFor(PlaceOrder, message => void received.push(message))
          )
      )
      await bus.send(PlaceOrder(orderData()))
      await queue.idle()
      await bus.dispose()
      expect(received).toEqual([expect.objectContaining(receivedOrder)])
    })
  })

  describe('when a sender passes a Date to a schema that coerces it', () => {
    const Coerced = defineCommand('@node-ts/bus-core/coerced')(
      z.object({ at: z.coerce.date() })
    )
    const queue = new JsonInMemoryQueue()
    const logger = new RecordingLogger()
    const received: object[] = []

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue, logger).withHandler(
          handlerFor(Coerced, message => void received.push(message))
        )
      )
      await bus.send(Coerced({ at: new Date(PLACED_AT) }))
      await queue.idle()
      await bus.dispose()
    })

    it('should give handlers a Date', () => {
      expect(received).toEqual([
        { at: new Date(PLACED_AT), $name: Coerced.NAME, $version: 0 }
      ])
    })

    it("should not warn that JSON can't restore it", () => {
      expect(logger.logs.filter(log => log.startsWith('warn'))).toEqual([])
    })
  })

  describe('when two declarations have the same $name', () => {
    const name = '@node-ts/bus-core/declared-twice'
    const schema = z.object({ id: z.string() })
    const First = defineCommand(name)(schema)
    const SameSchema = defineCommand(name)(schema)
    const OtherSchema = defineCommand(name)(z.object({ id: z.string() }))
    const WithoutSchema = defineCommand(name)<{ id: string }>()

    it('should accept them if they have the same schema', () => {
      expect(() =>
        Bus.configure().withHandler(
          handlerFor(First, () => 1),
          handlerFor(SameSchema, () => 2)
        )
      ).not.toThrow()
    })

    it.each([
      ['different schemas', First, OtherSchema],
      ['a schema and none', First, WithoutSchema],
      ['no schema and one', WithoutSchema, First]
    ])('should refuse them if they have %s', (_, first, second) => {
      expect(() =>
        Bus.configure().withHandler(
          handlerFor(first, () => 1),
          handlerFor(second, () => 2)
        )
      ).toThrow(MessageSchemaConflict)
    })

    it('should refuse a workflow that declares one differently from a handler', async () => {
      class State extends WorkflowState {
        static NAME = '@node-ts/bus-core/declared-twice-state'
        $name = State.NAME
      }
      const bus = configureBus(new InMemoryQueue())
        .withHandler(handlerFor(First, () => 1))
        .withWorkflow(defineWorkflow(State).startedBy(OtherSchema, () => ({})))
        .build()
      await expect(bus.initialize()).rejects.toThrow(MessageSchemaConflict)
      await bus.dispose()
    })
  })

  describe('when a receiver passes in an invalid message', () => {
    const queue = new InMemoryQueue()
    const handled: object[] = []
    let bus: BusInstance
    let result: unknown

    beforeAll(async () => {
      bus = configureBus(queue)
        .withReceiver({
          receive: async (messages: Message[]) =>
            messages.map(domainMessage => ({
              id: randomUUID(),
              domainMessage,
              raw: { headers: {} },
              attributes: { attributes: {}, stickyAttributes: {} },
              failedAttempts: 0
            }))
        })
        .withHandler(handlerFor(PlaceOrder, order => void handled.push(order)))
        .build()
      await bus.initialize()
      result = await bus
        .receive([
          unchecked(PlaceOrder, { orderId: 1 }),
          PlaceOrder(orderData())
        ])
        .catch((error: unknown) => error)
      await bus.dispose()
    })

    it('should dead-letter it and report the batch as handled', () => {
      expect(queue.deadLetterQueue.map(failureTextOf)).toEqual([
        expect.stringContaining('ReceivedMessageSchemaMismatch')
      ])
      expect(result).toBeUndefined()
      expect(handled).toEqual([expect.objectContaining(receivedOrder)])
    })
  })

  describe('when an application adds a schema property of its own to a declaration', () => {
    // As its own middleware may use, from before the bus had schemas
    const schema: StandardSchema<{ orderId: string }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ issues: [{ message: 'Invalid' }] })
      }
    }
    const WithProperty = Object.assign(
      defineCommand('@node-ts/bus-core/own-schema')<{ orderId: string }>(),
      { schema }
    )
    class ClassWithProperty extends Command {
      static readonly NAME = '@node-ts/bus-core/own-schema-class'
      static readonly schema = schema
      readonly $name = ClassWithProperty.NAME
      readonly $version = 0
    }
    const queue = new JsonInMemoryQueue()
    const received: string[] = []

    beforeAll(async () => {
      const bus = await startBus(
        configureBus(queue).withHandler(
          handlerFor(
            WithProperty,
            ({ orderId }) => void received.push(orderId)
          ),
          handlerFor(
            ClassWithProperty,
            ({ $name }) => void received.push($name)
          )
        )
      )
      await bus.send(WithProperty({ orderId: '1' }))
      await bus.send(new ClassWithProperty())
      await queue.idle()
      await bus.dispose()
    })

    it('should not apply it', () => {
      expect(received).toEqual(['1', ClassWithProperty.NAME])
    })
  })
})
