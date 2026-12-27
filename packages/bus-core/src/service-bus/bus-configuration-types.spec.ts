import {
  Command,
  defineEvent,
  Message,
  MessageAttributes,
  MessageDeclaration,
  MessageTypes
} from '@node-ts/bus-messages'
import { Handler, HandlerDefinition, handlerFor, HandlerFor } from '../handler'
import { ClassConstructor } from '../util'
import {
  defineWorkflow,
  FunctionWorkflow,
  Workflow,
  WorkflowMapper,
  WorkflowState
} from '../workflow'
import { Bus } from './bus'
import {
  BusConfiguration,
  BusConfigurationWithMessageTypes
} from './bus-configuration'

class Placed extends Command {
  static NAME = 'placed'
  $name = Placed.NAME
  $version = 0
  constructor(readonly orderId: string) {
    super()
  }
}

class Paid extends Command {
  static NAME = 'paid'
  $name = Paid.NAME
  $version = 0
  constructor(
    readonly orderId: string,
    readonly paidAt: Date
  ) {
    super()
  }
}

class Envelope<T> extends Command {
  static NAME = 'envelope'
  $name = Envelope.NAME
  $version = 0
  constructor(readonly payload: T) {
    super()
  }
}

class WithoutFields extends Command {
  static NAME = 'without-fields'
  $name = WithoutFields.NAME
  $version = 0
}

const Counted = defineEvent('counted')<{ count: number }>()
const Dated = defineEvent('dated')<{ at?: Date }>()
const Union = defineEvent('union')<
  { kind: 'a'; count: number } | { kind: 'b'; name: string }
>()

class PlacedHandler implements Handler<Placed> {
  constructor(private readonly dependency: string) {}
  get messageType() {
    return Placed
  }
  handle(message: Placed) {
    return message.orderId + this.dependency
  }
}

class PaidHandler implements Handler<Paid> {
  get messageType() {
    return Paid
  }
  handle(message: Paid) {
    return message.paidAt
  }
}

// Its getter says less than its handle() does
class DatedEnvelopeHandler implements Handler<Envelope<{ at: Date }>> {
  get messageType() {
    return Envelope
  }
  handle(message: Envelope<{ at: Date }>) {
    return message.payload.at
  }
}

const placed = handlerFor(Placed, async m => m.orderId)
const paid = handlerFor(Paid, async m => m.paidAt)
const counted = handlerFor(Counted, m => m.count)
const dated = handlerFor(Dated, m => m.at)
const union = handlerFor(Union, m => m.kind)
const withAttributes = handlerFor<
  Placed,
  MessageAttributes<{ tenant: string }>
>(Placed, (_message, { attributes }) => attributes.tenant)

class OrderState extends WorkflowState {
  $name = 'order-state'
  orderId: string
}

class DatedState extends WorkflowState {
  $name = 'dated-state'
  orderId: string
  due?: Date
}

class OrderWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<OrderState, OrderWorkflow>) {
    mapper
      .withState(OrderState)
      .startedBy(Placed, 'start')
      .when(Counted, 'count', {
        lookup: m => String(m.count),
        mapsTo: 'orderId'
      })
  }
  start(message: Placed, _state: OrderState, _attributes: MessageAttributes) {
    return { orderId: message.orderId }
  }
  async count(_message: { count: number }) {
    return this.completeWorkflow()
  }
  // Not a handler, so what it takes isn't a message
  private helper(options: { at: Date }) {
    return options.at
  }
}

class PaidWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<OrderState, PaidWorkflow>) {
    mapper.withState(OrderState).startedBy(Paid, 'start')
  }
  start({ paidAt }: { paidAt: Date }) {
    return { orderId: paidAt.toISOString() }
  }
}

class DatedStateWorkflow extends Workflow<DatedState> {
  configureWorkflow(mapper: WorkflowMapper<DatedState, DatedStateWorkflow>) {
    mapper.withState(DatedState).startedBy(Placed, 'start')
  }
  start() {
    return {}
  }
}

class AnyMapperWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<any, any>) {
    mapper.withState(OrderState)
  }
  start(message: any) {
    return { orderId: message.orderId }
  }
}

const placedWorkflow = defineWorkflow(OrderState).startedBy(Placed, m => ({
  orderId: m.orderId
}))
const placedThenPaidWorkflow = placedWorkflow.when(
  Paid,
  { lookup: m => m.orderId, mapsTo: 'orderId' },
  () => undefined
)
const paidWorkflow = defineWorkflow(OrderState).startedBy(Paid, m => ({
  orderId: m.orderId
}))
const datedStateWorkflow = defineWorkflow(DatedState).startedBy(Placed, () => ({
  due: new Date()
}))

const resolver = { resolveWith: () => true }
interface S3Event {
  Records: { eventTime: string }[]
}
interface DatedSystemEvent {
  at: Date
}
class S3Handler {
  handle(_message: S3Event) {}
}
class DatedSystemHandler {
  handle(_message: DatedSystemEvent) {}
}

const messageTypes: MessageTypes = { messages: {}, types: {} }
const untyped = (): BusConfiguration => Bus.configure()
const typed = () => Bus.configure().withMessageTypes(messageTypes)

/**
 * Only the compiler checks these, and ts-jest fails on an `@ts-expect-error` that finds no error
 */
const compiles = (_: () => void): void => expect(_).toBeInstanceOf(Function)

describe('BusConfiguration types', () => {
  describe('when message types are not given', () => {
    it('should accept handlers of messages that JSON restores', () => {
      compiles(() => {
        untyped().withHandler()
        untyped().withHandler(
          placed,
          counted,
          union,
          PlacedHandler,
          withAttributes,
          handlerFor(WithoutFields, () => undefined),
          handlerFor(Placed, PlacedHandler),
          handlerFor<Envelope<{ id: string }>>(Envelope, m => m.payload.id)
        )
        untyped().withHandler(
          { messageType: Placed, messageHandler: m => m.orderId },
          { messageType: Counted, messageHandler: m => m.count },
          { messageType: Placed, messageHandler: PlacedHandler }
        )
      })
    })

    it('should accept them in arrays and tuples', () => {
      compiles(() => {
        const handlers = [placed, counted, union, PlacedHandler]
        const tuple = [placed, PlacedHandler] as const
        untyped().withHandler(...handlers)
        untyped().withHandler(PlacedHandler, ...handlers)
        untyped().withHandler(...tuple)
      })
    })

    it('should reject handlers of messages that JSON does not restore', () => {
      compiles(() => {
        // @ts-expect-error paidAt is a Date
        untyped().withHandler(paid)
        // @ts-expect-error at is an optional Date
        untyped().withHandler(dated)
        // @ts-expect-error a class handler
        untyped().withHandler(PaidHandler)
        untyped().withHandler(
          // @ts-expect-error an inline handler
          { messageType: Paid, messageHandler: m => m.paidAt }
        )
        // @ts-expect-error after other configuration
        untyped().withConcurrency(2).withHandler(paid)
      })
    })

    it('should report the handler at fault', () => {
      compiles(() => {
        untyped().withHandler(
          placed,
          // @ts-expect-error only this one
          PaidHandler,
          PlacedHandler
        )
      })
    })

    it('should reject one among others in an array', () => {
      compiles(() => {
        const handlers = [placed, paid]
        // @ts-expect-error one of them has a Date
        untyped().withHandler(...handlers)
      })
    })

    it('should reject one among class handlers in an array, or one or the other', () => {
      compiles(() => {
        // Paid has every field of Placed, so without help the compiler keeps only the type of PlacedOnlyHandler
        class PlacedOnlyHandler implements Handler<Placed> {
          get messageType() {
            return Placed
          }
          handle(message: Placed) {
            return message.orderId
          }
        }
        class PaidOnlyHandler implements Handler<Paid> {
          get messageType() {
            return Paid
          }
          handle(message: Paid) {
            return message.orderId
          }
        }
        class WithoutFieldsHandler implements Handler<WithoutFields> {
          get messageType() {
            return WithoutFields
          }
          handle(message: WithoutFields) {
            return message.$name
          }
        }
        const handlers = [PlacedOnlyHandler, PaidOnlyHandler]
        const besideOneWithoutFields = [WithoutFieldsHandler, PaidOnlyHandler]
        const functions = [
          handlerFor(Placed, () => undefined),
          handlerFor(Paid, () => undefined)
        ]
        const either = handlers.length ? PlacedOnlyHandler : PaidOnlyHandler
        // @ts-expect-error one of them has a Date
        untyped().withHandler(...handlers)
        // @ts-expect-error one of them has a Date
        untyped().withHandler(...besideOneWithoutFields)
        // @ts-expect-error one of them has a Date
        untyped().withHandler(...functions)
        // @ts-expect-error one or the other
        untyped().withHandler(either)
      })
    })

    it('should keep apart messages whose $name is a literal, even with fields of the same names', () => {
      class Quoted extends Command {
        static readonly NAME = 'quoted'
        readonly $name = Quoted.NAME
        $version = 0
        room: { id: string }
      }
      class Booked extends Command {
        static readonly NAME = 'booked'
        readonly $name = Booked.NAME
        $version = 0
        room: { id: string; at: Date }
      }
      compiles(() => {
        const handlers = [
          handlerFor(Quoted, () => undefined),
          handlerFor(Booked, () => undefined)
        ]
        // @ts-expect-error one of them has a Date
        untyped().withHandler(...handlers)
        let workflow = defineWorkflow(OrderState).startedBy(
          Quoted,
          () => undefined
        )
        // @ts-expect-error its type only has Quoted, so Booked would go unchecked
        workflow = workflow.when(Booked, () => undefined)
        return workflow
      })
    })

    it('should take a conditional list of handlers or workflows from a variable', () => {
      compiles(() => {
        const condition: boolean = Math.random() > 1
        const handlers = condition ? [PlacedHandler, counted] : [PlacedHandler]
        const workflows = condition ? [placedWorkflow] : []
        untyped()
          .withHandler(...handlers)
          .withWorkflow(...workflows)
        const withDates = condition ? [placed, paid] : [placed]
        // @ts-expect-error one of them has a Date
        untyped().withHandler(...withDates)
      })
    })

    it('should reject a bus that is configured in steps', () => {
      compiles(() => {
        const bus = Bus.configure()
        // @ts-expect-error the check is on the argument, not build()
        bus.withHandler(paid)
      })
    })

    it('should reject a class handler whose handle() takes more than its messageType says', () => {
      compiles(() => {
        // @ts-expect-error registered itself
        untyped().withHandler(DatedEnvelopeHandler)
        // @ts-expect-error through handlerFor
        untyped().withHandler(handlerFor(Envelope, DatedEnvelopeHandler))
        untyped().withHandler(
          // @ts-expect-error inline
          { messageType: Envelope, messageHandler: DatedEnvelopeHandler }
        )
      })
    })

    it('should reject types that no longer say which message is handled', () => {
      compiles(() => {
        const handlers: HandlerFor<Message, HandlerDefinition<any>>[] = [paid]
        const classes: ClassConstructor<Handler<any>>[] = [PaidHandler]
        const anyClasses: ClassConstructor<Handler>[] = []
        // @ts-expect-error a handler of any message
        untyped().withHandler(...handlers)
        // @ts-expect-error a class handler of any message
        untyped().withHandler(...classes)
        // @ts-expect-error a class handler with no message given
        untyped().withHandler(...anyClasses)

        const register = <TMessage extends Message>(
          message: MessageDeclaration<TMessage>
        ) =>
          untyped().withHandler(
            // @ts-expect-error TMessage could be any message
            handlerFor(message, () => undefined)
          )
        return register
      })
    })

    it('should reject custom handlers of messages that JSON does not restore', () => {
      compiles(() => {
        untyped()
          .withCustomHandler((m: S3Event) => m.Records, resolver)
          .withCustomHandler<S3Event>(m => m.Records, {
            resolveWith: m => !!m.Records
          })
          .withCustomHandler(S3Handler, resolver)
          .withCustomHandler((m: any) => m, resolver)
          .withCustomHandler((m: unknown) => m, resolver)
          .withCustomHandler(() => undefined, resolver)
        // @ts-expect-error at is a Date
        untyped().withCustomHandler((m: DatedSystemEvent) => m.at, resolver)
        // @ts-expect-error a class handler
        untyped().withCustomHandler(DatedSystemHandler, resolver)
      })
    })

    it('should reject workflows whose state or messages JSON does not restore', () => {
      compiles(() => {
        untyped().withWorkflow(placedWorkflow, OrderWorkflow)
        untyped().withWorkflow(...[placedWorkflow, OrderWorkflow])
        // @ts-expect-error a message has a Date
        untyped().withWorkflow(placedThenPaidWorkflow)
        // @ts-expect-error the state has a Date
        untyped().withWorkflow(datedStateWorkflow)
        // @ts-expect-error a handler of a class workflow takes a Date
        untyped().withWorkflow(PaidWorkflow)
        // @ts-expect-error the state of a class workflow has a Date
        untyped().withWorkflow(DatedStateWorkflow)
        // @ts-expect-error a mapper typed any, and a handler that takes any
        untyped().withWorkflow(AnyMapperWorkflow)
      })
    })

    it('should keep the messages of each function workflow, however they are held', () => {
      compiles(() => {
        // Paid has every field of Placed, so without help the compiler keeps only the type of placedWorkflow
        const workflows = [placedWorkflow, paidWorkflow]
        // @ts-expect-error held in an array
        untyped().withWorkflow(...workflows)
        const either = workflows.length ? placedWorkflow : paidWorkflow
        // @ts-expect-error one or the other
        untyped().withWorkflow(either)
        let steps = defineWorkflow(OrderState)
        // @ts-expect-error its type has no messages, and keeps none
        steps = steps.startedBy(Paid, () => undefined)
        // @ts-expect-error which leaves them unknown here
        untyped().withWorkflow(steps)
      })
    })

    it('should reject workflows whose type no longer says what they handle', () => {
      compiles(() => {
        const annotated: FunctionWorkflow<OrderState> = placedThenPaidWorkflow
        const classes: ClassConstructor<Workflow<OrderState>>[] = [PaidWorkflow]
        // @ts-expect-error the annotation hides the messages
        untyped().withWorkflow(annotated)
        // @ts-expect-error the annotation hides the handlers
        untyped().withWorkflow(...classes)
      })
    })
  })

  describe('when message types are given', () => {
    it('should accept every handler and workflow', () => {
      compiles(() => {
        const handlers: HandlerFor<Message, HandlerDefinition<any>>[] = [paid]
        const classes: ClassConstructor<Handler<any>>[] = [PaidHandler]
        const workflows: ClassConstructor<Workflow<OrderState>>[] = []
        const annotated: FunctionWorkflow<OrderState> = placedThenPaidWorkflow
        typed()
          .withHandler(placed, paid, counted, dated, PaidHandler)
          .withHandler(withAttributes, handlerFor(Envelope, PlacedHandler))
          .withHandler(DatedEnvelopeHandler)
          .withHandler(...handlers)
          .withHandler(...classes)
          .withCustomHandler((m: DatedSystemEvent) => m.at, resolver)
          .withWorkflow(placedWorkflow, placedThenPaidWorkflow, PaidWorkflow)
          .withWorkflow(datedStateWorkflow, DatedStateWorkflow)
          .withWorkflow(AnyMapperWorkflow, annotated, ...workflows)
        typed().withHandler({
          messageType: Paid,
          messageHandler: (m, { correlationId }, ctx) => [
            m.paidAt.getTime(),
            correlationId,
            ctx.failMessage
          ]
        })
      })
    })

    it('should accept them after other configuration', () => {
      compiles(() => {
        const bus: BusConfigurationWithMessageTypes = typed()
          .withConcurrency(2)
          .withSentMessages(Paid)
          .withMessageTypes(messageTypes)
          .withHandler(paid)
        bus.withHandler(paid)
      })
    })

    it('should accept a message whose type expands forever', () => {
      interface Nest<T> {
        value: T
        next?: Nest<T[]>
      }
      const Nested = defineEvent('nested')<{ nest: Nest<string> }>()
      compiles(() => {
        typed().withHandler(handlerFor(Nested, () => undefined))
      })
    })

    it('should reject registering before they are given, or on the original variable', () => {
      compiles(() => {
        // @ts-expect-error the handler is registered first
        untyped().withHandler(paid).withMessageTypes(messageTypes)
        const bus = Bus.configure()
        bus.withMessageTypes(messageTypes)
        // @ts-expect-error bus still has its own type
        bus.withHandler(paid)
      })
    })
  })

  describe('when a helper registers handlers', () => {
    it('should only accept any message on a configuration that was given message types', () => {
      compiles(() => {
        const register = (bus: BusConfigurationWithMessageTypes) =>
          bus.withHandler(paid)
        register(typed())
        // @ts-expect-error it has no message types
        register(Bus.configure())
        // @ts-expect-error nor does this
        const bus: BusConfigurationWithMessageTypes = Bus.configure()
        return bus
      })
    })

    it('should let it give the message types itself', () => {
      compiles(() => {
        const register = <TBus extends BusConfiguration>(bus: TBus) =>
          bus.withMessageTypes(messageTypes).withHandler(paid)
        register(Bus.configure())
        const registerAny = <TMessage extends Message>(
          message: MessageDeclaration<TMessage>
        ) => typed().withHandler(handlerFor(message, () => undefined))
        registerAny(Paid)
      })
    })
  })

  describe('when a configuration is extended', () => {
    class MyConfiguration extends BusConfiguration {
      withDefaults(): this {
        return this.withConcurrency(5)
      }
    }

    it('should check it, and keep its own methods once message types are given', () => {
      compiles(() => {
        // @ts-expect-error it has no message types
        new MyConfiguration().withHandler(paid)
        new MyConfiguration()
          .withMessageTypes(messageTypes)
          .withDefaults()
          .withHandler(paid)
          .withDefaults()
      })
    })
  })

  describe('when an inline handler is mistyped', () => {
    it('should reject it with and without message types', () => {
      compiles(() => {
        untyped().withHandler({
          messageType: Placed,
          // @ts-expect-error Placed has no such field
          messageHandler: m => m.nope
        })
        typed().withHandler({
          messageType: Placed,
          // @ts-expect-error nor have the attributes
          messageHandler: (_, attributes) => attributes.nope
        })
        untyped().withHandler({
          messageType: Placed,
          // @ts-expect-error it takes more than its message
          messageHandler: (m: Placed & { at: Date }) => m.at
        })
        typed().withHandler({
          messageType: Placed,
          // @ts-expect-error with message types too
          messageHandler: (m: Placed & { at: Date }) => m.at
        })
      })
    })
  })
})
