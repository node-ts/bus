import {
  Command,
  defineCommand,
  defineEvent,
  messageAttributes,
  MessageAttributes,
  MessageOf,
  StandardSchema,
  UnrestoredFields
} from '@node-ts/bus-messages'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import * as v from 'valibot'
import { z } from 'zod'
import { Handler, HandlerContext, handlerFor } from '../handler'
import { compileExample } from '../test/compile-example'
import { SCHEMA_LIBRARIES } from '../test/schema-libraries'
import { handlerContext, receivedMessage, testWorkflow } from '../testing'
import {
  defineWorkflow,
  Workflow,
  WorkflowMapper,
  WorkflowState,
  WorkflowStatus
} from '../workflow'
import { Bus } from './bus'

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false

/** Compiles only when the types are the same */
const same = <A, B>(
  ..._matches: Equal<A, B> extends true ? [] : [{ actual: A; expected: B }]
): void => undefined

/** The same, for the type of a value */
const hasType =
  <TExpected>() =>
  <TActual>(
    _value: TActual,
    ..._matches: Equal<TActual, TExpected> extends true
      ? []
      : [{ actual: TActual; expected: TExpected }]
  ): void =>
    undefined

const toDate = (text: string) => new Date(text)

const PlaceOrder = defineCommand('test/place-order', { version: 1 })(
  z.object({
    orderId: z.string(),
    note: z.string().optional(),
    placedAt: z.iso.datetime().transform(toDate),
    lines: z.array(
      z.object({ sku: z.string(), quantity: z.number().default(1) })
    )
  })
)
type PlaceOrder = MessageOf<typeof PlaceOrder>

const OrderPlaced = defineEvent('test/order-placed')(
  v.object({
    orderId: v.string(),
    placedAt: v.pipe(v.string(), v.isoTimestamp(), v.transform(toDate))
  })
)
type OrderPlaced = MessageOf<typeof OrderPlaced>

const [, , { order: arkTypeOrder }] = SCHEMA_LIBRARIES
const OrderPaid = defineEvent('test/order-paid')(arkTypeOrder)

const Plain = defineCommand('test/plain')<{ orderId: string }>()
const WithDate = defineCommand('test/with-date')<{ at: Date }>()

class OrderState extends WorkflowState {
  static readonly NAME = 'test/order-state'
  $name = OrderState.NAME
  orderId: string
}

const placeOrderHandler = handlerFor(PlaceOrder, async (order, _, ctx) => {
  hasType<PlaceOrder>()(order)
  hasType<Date>()(order.placedAt)
  await ctx.send(
    PlaceOrder({
      orderId: '1',
      placedAt: order.placedAt.toISOString(),
      lines: []
    })
  )
  await ctx.publish(OrderPlaced({ orderId: '1', placedAt: '' }))
  await ctx.reply(OrderPlaced({ orderId: '1', placedAt: '' }))
})
const withDateHandler = handlerFor(WithDate, ({ at }) => at.getTime())

const orderWorkflow = defineWorkflow(OrderState)
  .startedBy(PlaceOrder, async (order, _, ctx) => {
    hasType<Date>()(order.placedAt)
    await ctx.send(
      PlaceOrder({ orderId: '1', placedAt: '', lines: [{ sku: 'a' }] }),
      { deliverAfter: 10 }
    )
    return { orderId: order.orderId }
  })
  .when(
    OrderPlaced,
    {
      lookup: event => {
        hasType<Date>()(event.placedAt)
        return event.orderId
      },
      mapsTo: 'orderId'
    },
    (event, _, ctx) => {
      hasType<Date>()(event.placedAt)
      return ctx.complete()
    }
  )

class OrderWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<OrderState, OrderWorkflow>) {
    mapper
      .withState(OrderState)
      .startedBy(PlaceOrder, 'start')
      .when(OrderPlaced, 'placed', {
        lookup: ({ orderId }) => orderId,
        mapsTo: 'orderId'
      })
  }
  start({ orderId }: PlaceOrder) {
    return { orderId }
  }
  placed(_: OrderPlaced) {
    return { $status: WorkflowStatus.Complete }
  }
}

class PlaceOrderHandler implements Handler<PlaceOrder> {
  get messageType() {
    return PlaceOrder
  }
  handle(order: PlaceOrder, _: MessageAttributes, _ctx: HandlerContext) {
    order.placedAt.getTime()
  }
}

/** Compiles `check` without running it */
const compiles = (_check: () => unknown): void => undefined

// These are compile-time checks: ts-jest fails the suite on a type error, or on an unused @ts-expect-error
describe('message schemas', () => {
  // Some compile bus-core's source
  jest.setTimeout(60_000)

  describe('when a message is declared with a schema', () => {
    it("should have the output's fields, and only those, $name and $version", () => {
      same<PlaceOrder['$name'], 'test/place-order'>()
      same<PlaceOrder['lines'][number]['quantity'], number>()
      same<
        keyof PlaceOrder,
        'orderId' | 'note' | 'placedAt' | 'lines' | '$name' | '$version'
      >()
      same<OrderPlaced['placedAt'], Date>()
      handlerFor(OrderPaid, ({ placedAt }) => hasType<Date>()(placedAt))
    })

    it('should be created from the input', () => {
      compiles(() => {
        const sent = PlaceOrder({ orderId: '1', placedAt: '', lines: [] })
        hasType<string>()(sent.placedAt)
        // @ts-expect-error a Date isn't the input
        PlaceOrder({ orderId: '1', placedAt: new Date(), lines: [] })
        // @ts-expect-error unknown field
        PlaceOrder({ orderId: '1', placedAt: '', lines: [], other: 1 })
        // @ts-expect-error it has required fields
        PlaceOrder()
      })
    })

    it('should be accepted without message types, though its output has Dates', () => {
      compiles(() => {
        const bus = Bus.configure()
          .withHandler(placeOrderHandler, PlaceOrderHandler)
          .withHandler(
            ...[
              placeOrderHandler,
              handlerFor(OrderPlaced, ({ placedAt }) => placedAt.getTime())
            ]
          )
          .withHandler(
            handlerFor<PlaceOrder>(PlaceOrder, ({ placedAt }) =>
              placedAt.getTime()
            ),
            handlerFor<PlaceOrder, MessageAttributes<{ tenant: string }>>(
              PlaceOrder,
              ({ placedAt }, { attributes }) =>
                attributes.tenant + placedAt.getTime()
            )
          )
          .withWorkflow(orderWorkflow, OrderWorkflow)
          .withSentMessages(PlaceOrder, Plain)
        bus.withMessageTypes().withHandler(placeOrderHandler, withDateHandler)
      })
    })

    it('should not hide a message without a schema that has a Date', () => {
      compiles(() => {
        // @ts-expect-error a Date without message types
        Bus.configure().withHandler(withDateHandler)
        // @ts-expect-error the same, next to a message with a schema
        Bus.configure().withHandler(placeOrderHandler, withDateHandler)
        const AnyVersion = defineCommand('test/any-version')<{ at: Date }>()
        const anyVersion = handlerFor(
          AnyVersion,
          (_: MessageOf<typeof AnyVersion> & { $version: any }) => 1
        )
        // @ts-expect-error the same
        Bus.configure().withHandler(anyVersion)
        same<UnrestoredFields<{ $version: any; at: Date }>, 'at (Date)'>()
        same<UnrestoredFields<{ $version: {}; at: Date }>, 'at (Date)'>()
        const Nested = defineCommand('test/nested')<{ order: PlaceOrder }>()
        // @ts-expect-error the schema of a message inside another isn't applied
        Bus.configure().withHandler(handlerFor(Nested, ({ order }) => order))
      })
    })

    it('should keep its type when copied', () => {
      compiles(() => {
        const copy = (order: PlaceOrder) =>
          hasType<Date>()({ ...order, extra: 1 }.placedAt)

        // A plain number is still a $version
        const order: PlaceOrder = {
          $name: 'test/place-order',
          $version: 1,
          orderId: '1',
          placedAt: new Date(),
          lines: []
        }
        copy(order)
        void placeOrderHandler.messageHandler(
          order,
          messageAttributes(),
          handlerContext()
        )
      })
    })
  })

  describe('when a custom handler takes such a message', () => {
    it('should check it as any other, since no schema is applied for it', () => {
      compiles(() => {
        Bus.configure().withCustomHandler(
          // @ts-expect-error a Date without message types
          (order: PlaceOrder) => order.placedAt.getTime(),
          { resolveWith: () => true }
        )
        Bus.configure().withCustomHandler(
          (order: { orderId: string }) => order.orderId,
          { resolveWith: () => true }
        )
      })
    })
  })

  describe('when messages are recorded or delivered in a test', () => {
    it('should have the type they are sent or received with', () => {
      compiles(async () => {
        const ctx = handlerContext()
        const [sent] = ctx.sentOf(PlaceOrder)
        hasType<string>()(sent.message.placedAt)
        const [published] = ctx.publishedOf(OrderPlaced)
        hasType<string>()(published.message.placedAt)
        const [replied] = ctx.repliedOf(OrderPlaced)
        hasType<string>()(replied.message.placedAt)
        const [plain] = ctx.sentOf(WithDate)
        hasType<Date>()(plain.message.at)

        const received = receivedMessage(OrderPlaced, {
          orderId: '1',
          placedAt: ''
        })
        hasType<OrderPlaced>()(received)
        const result = await testWorkflow(orderWorkflow).when(
          PlaceOrder({ orderId: '1', placedAt: '', lines: [] })
        )
        hasType<Readonly<OrderState> | undefined>()(result.state)
        void placeOrderHandler.messageHandler(
          // @ts-expect-error the sent form isn't what a handler gets
          PlaceOrder({ orderId: '1', placedAt: '', lines: [] }),
          messageAttributes(),
          ctx
        )
      })
    })
  })

  describe('when a schema is of a less common kind', () => {
    interface Tree {
      value: string
      children: Tree[]
    }

    it('should infer its types', () => {
      compiles(() => {
        const Coerced = defineCommand('a')(z.object({ at: z.coerce.date() }))
        Coerced({ at: new Date() })
        const Codec = defineCommand('b')(
          z.object({
            at: z.codec(z.iso.datetime(), z.date(), {
              decode: toDate,
              encode: date => date.toISOString()
            })
          })
        )
        Codec({ at: '' })
        const Union = defineCommand('c')(
          z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('card'), last4: z.string() }),
            z.object({
              kind: z.literal('cash'),
              at: z.iso.date().transform(toDate)
            })
          ])
        )
        const Dictionary = defineCommand('d')(z.record(z.string(), z.number()))
        Dictionary({ a: 1 })
        const Empty = defineCommand('e')(z.object({}))
        Empty()
        const Money = defineCommand('f')(
          z.object({
            total: z.string().transform(BigInt),
            tags: z.array(z.string()).transform(tags => new Set(tags))
          })
        )
        const Branded = defineCommand('g')(
          z.object({ id: z.string().brand<'Id'>() }).readonly()
        )
        const Loose = defineCommand('h')(z.looseObject({ id: z.string() }))
        const tree: z.ZodType<Tree> = z.lazy(() =>
          z.object({ value: z.string(), children: z.array(tree) })
        )
        const Recursive = defineCommand('i')(z.object({ root: tree }))
        Bus.configure().withHandler(
          handlerFor(Coerced, ({ at }) => at.getTime()),
          handlerFor(Codec, ({ at }) => at.getTime()),
          handlerFor(Union, order =>
            order.kind === 'cash' ? order.at.getTime() : order.last4
          ),
          handlerFor(Dictionary, ({ a }) => a),
          handlerFor(Empty, ({ $name }) => $name),
          handlerFor(Money, ({ total }) => total + 1n),
          handlerFor(Branded, ({ id }) => id),
          handlerFor(Loose, ({ id }) => id),
          handlerFor(Recursive, ({ root }) => root.children)
        )
      })
    })

    it("should accept the types of the spec's own package", () => {
      compiles(() => {
        type Input = { id: string; at: string }
        type Output = { id: string; at: Date }
        const spec = null as unknown as StandardSchemaV1<Input, Output>
        const ours: StandardSchema<Input, Output> = spec
        const FromSpec = defineCommand('test/spec')(spec)
        same<MessageOf<typeof FromSpec>['at'], Date>()
        const theirs: StandardSchemaV1<Input, object> = FromSpec.schema
        return [ours, theirs]
      })
    })
  })

  describe('when an application has added a schema property of its own', () => {
    it('should keep the type of the message', () => {
      compiles(() => {
        const WithProperty = Object.assign(
          defineCommand('test/own-schema')<{ id: string; at: Date }>(),
          { schema: z.object({ id: z.string() }) }
        )
        same<MessageOf<typeof WithProperty>['at'], Date>()
        handlerFor(WithProperty, message => hasType<Date>()(message.at))
        Bus.configure().withHandler(
          // @ts-expect-error the bus doesn't apply that schema
          handlerFor(WithProperty, ({ at }) => at.getTime())
        )
        const Extended = Object.assign(PlaceOrder, { topic: 'orders' })
        same<MessageOf<typeof Extended>['placedAt'], Date>()
        handlerFor(Extended, order => hasType<Date>()(order.placedAt))
      })
    })
  })

  describe('when a message without a schema has the $version of one that has', () => {
    it('should still need message types for its Date', () => {
      compiles(() => {
        const Copied = defineCommand('test/copied')<Omit<PlaceOrder, '$name'>>()
        class CopiedClass extends Command {
          static readonly NAME = 'test/copied-class'
          readonly $name = CopiedClass.NAME
          readonly $version: PlaceOrder['$version'] = 0
          placedAt: Date
        }
        Bus.configure()
          // @ts-expect-error its own schema isn't applied, as it has none
          .withHandler(handlerFor(Copied, ({ placedAt }) => placedAt.getTime()))
        Bus.configure()
          // @ts-expect-error the same
          .withHandler(handlerFor(CopiedClass, ({ placedAt }) => placedAt))
      })
    })
  })

  describe('when a schema can not be used for a message', () => {
    const compile = (schema: string) =>
      compileExample(
        __dirname,
        `
import { defineCommand } from '@node-ts/bus-messages'
import { z } from 'zod'
import * as v from 'valibot'
class Money { constructor(readonly amount: number) {} add() { return this } }
defineCommand('test/a')(>>>${schema})`
      )
    const NOT_JSON =
      "JSON can't carry these fields of the schema's input. Take a JSON type such as an ISO string, and transform it"
    const NOT_FIELDS = "'A message is an object of fields'"
    const RESERVED =
      'Leave $name and $version out of the schema. The bus adds them'

    it.each([
      ['a Date', 'z.object({ at: z.date() })', NOT_JSON, 'at (Date)'],
      ["Valibot's Date", 'v.object({ at: v.date() })', NOT_JSON, 'at (Date)'],
      [
        'a nested Date',
        'z.object({ lines: z.array(z.object({ at: z.date() })) })',
        NOT_JSON,
        'lines[].at (Date)'
      ],
      ['an array', 'z.array(z.string())', NOT_FIELDS],
      ['a string', 'z.string()', NOT_FIELDS],
      ['any', 'z.any()', NOT_FIELDS],
      [
        'a nullable object',
        'z.object({ a: z.string() }).nullable()',
        NOT_FIELDS
      ],
      [
        'an output that is not an object',
        'z.object({ a: z.string() }).transform(o => o.a)',
        NOT_FIELDS
      ],
      ['$name', 'z.object({ $name: z.string() })', RESERVED],
      [
        '$version in one member of a union',
        'z.union([z.object({ a: z.string() }), z.object({ $version: z.number() })])',
        RESERVED
      ],
      [
        '$name in its output',
        'z.object({ a: z.string() }).transform(o => ({ ...o, $name: o.a }))',
        RESERVED
      ],
      [
        'a class instance as its output',
        'z.object({ amount: z.number() }).transform(o => new Money(o.amount))',
        "A schema's output must be a plain object, not a class instance"
      ]
    ])(
      'should report %s, naming the problem',
      (_, schema, problem, field = '') => {
        const errors = compile(schema)
        expect(errors).toHaveLength(1)
        expect(errors[0].text).toContain(problem)
        expect(errors[0].text).toContain(field)
        expect(errors[0].isAtMarker).toEqual(true)
      }
    )

    it('should not compile for a string, or in the place of the options', () => {
      compiles(() => {
        // @ts-expect-error a message has fields
        defineCommand('test/a')(z.string())
        // @ts-expect-error a schema goes in the second call
        defineCommand('test/a', z.object({ id: z.string() }))
        // @ts-expect-error undefined isn't a schema
        defineCommand('test/a')(undefined)
      })
    })
  })
})
