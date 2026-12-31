import {
  Command,
  defineCommand,
  Message,
  MessageAttributes,
  MessageDeclaration
} from '@node-ts/bus-messages'
import { defineWorkflow, FunctionWorkflow } from './define-workflow'
import {
  MessageWorkflowMapping,
  StartingWorkflowState,
  WorkflowStartMapping
} from './message-workflow-mapping'
import { Workflow, WorkflowMapper } from './workflow'
import { WorkflowState, WorkflowStateConstructor } from './workflow-state'

class OrderState extends WorkflowState {
  static NAME = '@node-ts/bus-core/workflow-key-types-spec-order-state'
  $name = OrderState.NAME

  orderId: string
  placedAt: Date
  address: string
  total?: number
  customer: { name: string }
}

const PlaceOrder = defineCommand(
  '@node-ts/bus-core/workflow-key-types-spec-place-order'
)<{ orderId: string; customerId?: string; line: number }>()

const PayOrder = defineCommand(
  '@node-ts/bus-core/workflow-key-types-spec-pay-order'
)<{ orderId: string }>()

const byOrderId = {
  lookup: (message: { orderId: string }) => message.orderId,
  mapsTo: 'orderId'
} as const

const workflow = defineWorkflow(OrderState)

type Starting = StartingWorkflowState<OrderState, 'orderId'>

/**
 * Whether two types are the same, rather than assignable to each other
 */
type IsSame<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false

const assertType = <T extends true>(): T | undefined => undefined

/**
 * A wrapper that applications write around `startedBy`
 */
const startByKey = <
  TState extends WorkflowState,
  TMessage extends Command & { orderId: string }
>(
  stateType: WorkflowStateConstructor<TState>,
  message: MessageDeclaration<TMessage>,
  mapping: WorkflowStartMapping<TMessage, TState>
): FunctionWorkflow<TState, any> =>
  defineWorkflow(stateType).startedBy(message, mapping, () => undefined)

class OrderWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<OrderState, OrderWorkflow>): void {
    mapper
      .withState(OrderState)
      .startedBy(PlaceOrder, 'place', { ...byOrderId, ifRunning: 'continue' })
      .startedBy(PayOrder, 'pay', { ...byOrderId, ifRunning: 'continue' })
  }

  place(_message: Message, state: Starting) {
    return { address: state.address ?? 'unknown' }
  }

  pay() {
    return { total: 1 }
  }

  takesFullState(_message: Message, state: OrderState) {
    return { address: state.address.trim() }
  }

  takesPartialState(_message: Message, state: Partial<OrderState>) {
    return { address: state.address }
  }
}

const mapper = new WorkflowMapper<OrderState, OrderWorkflow>(OrderWorkflow)

// These are compile-time checks: ts-jest fails the suite on a type error, or on an unused @ts-expect-error
describe('startedBy with a mapping', () => {
  it('should compile valid mappings', () => {
    const checks = () => {
      workflow
        .startedBy(PlaceOrder, { ...byOrderId, ifRunning: 'ignore' }, () => ({
          address: 'x'
        }))
        .startedBy(
          PayOrder,
          {
            lookup: ({ orderId }) => orderId,
            mapsTo: 'orderId',
            ifRunning: 'ignore',
            ifCompleted: 'startNew'
          },
          async (_message, state, ctx) => {
            // A new instance's state is typed as that of a handler without a mapping
            const address: string = state.address
            await ctx.send(PayOrder({ orderId: address }))
          }
        )
        .when(PayOrder, { ...byOrderId, ifNotFound: 'retry' }, () => undefined)
      workflow.startedBy(
        PlaceOrder,
        {
          lookup: () => new Date(),
          mapsTo: 'placedAt',
          ifRunning: 'continue'
        },
        (_message, state) => {
          const placedAt: Date = state.placedAt
          return { placedAt }
        }
      )
      workflow.startedBy(
        PlaceOrder,
        { ...byOrderId, ifRunning: 'continue' },
        (_message, state: Starting) => ({ address: state.address })
      )
      mapper.startedBy(PlaceOrder, 'takesPartialState', {
        ...byOrderId,
        ifRunning: 'continue'
      })
      mapper.startedBy(PlaceOrder, 'takesFullState', {
        ...byOrderId,
        ifRunning: 'ignore'
      })
      const annotated: WorkflowStartMapping<Message, OrderState> = {
        lookup: () => 'x',
        mapsTo: 'orderId',
        ifRunning: 'ignore'
      }
      workflow.startedBy(PlaceOrder, annotated, () => undefined)
      startByKey(OrderState, PlaceOrder, {
        lookup: message => message.orderId,
        mapsTo: 'orderId',
        ifRunning: 'ignore'
      })
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it('should give a continued start the key, and the rest as maybe missing', () => {
    const checks = () => {
      workflow.startedBy(
        PlaceOrder,
        { ...byOrderId, ifRunning: 'continue' },
        (_message, state) => {
          assertType<IsSame<typeof state.orderId, string>>()
          assertType<IsSame<typeof state.$workflowId, string>>()
          assertType<IsSame<typeof state.address, string | undefined>>()
          return { address: state.address }
        }
      )
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it('should compile a handler that types its state, with an inline lookup that has no types', () => {
    // The compiler checks the handler before it knows the type of such a mapping
    const checks = () => {
      const starting = (_message: Message, state: Starting) => ({
        address: state.address
      })
      const full = (_message: Message, state: OrderState) => ({
        address: state.address.trim()
      })
      workflow
        .startedBy(
          PlaceOrder,
          { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'continue' },
          starting
        )
        .startedBy(
          PayOrder,
          { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'continue' },
          (_message, state: Starting) => ({ address: state.address })
        )
      workflow
        .startedBy(
          PlaceOrder,
          { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'ignore' },
          full
        )
        .startedBy(
          PayOrder,
          { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'ignore' },
          (_message, state: OrderState) => ({ address: state.address })
        )
      mapper
        .startedBy(PlaceOrder, 'place', {
          lookup: m => m.orderId,
          mapsTo: 'orderId',
          ifRunning: 'continue'
        })
        .startedBy(PlaceOrder, 'takesFullState', {
          lookup: m => m.orderId,
          mapsTo: 'orderId',
          ifRunning: 'ignore'
        })
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it('should reject a wrong inline mapping where it is wrong, whatever state the handler takes', () => {
    const checks = () => {
      // @ts-expect-error ifRunning has no default
      mapper.startedBy(PlaceOrder, 'takesFullState', {
        lookup: m => m.orderId,
        mapsTo: 'orderId'
      })
      mapper.startedBy(PlaceOrder, 'takesFullState', {
        // @ts-expect-error orderId is a string, which a number never matches
        lookup: m => m.line,
        mapsTo: 'orderId',
        ifRunning: 'ignore'
      })
      mapper.startedBy(PlaceOrder, 'takesFullState', {
        lookup: m => m.orderId,
        // @ts-expect-error the bus sets $workflowId
        mapsTo: '$workflowId',
        ifRunning: 'ignore'
      })
      mapper.startedBy(
        PlaceOrder,
        // @ts-expect-error address may be missing
        'takesFullState',
        { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'continue' }
      )
      workflow.startedBy(
        PlaceOrder,
        { lookup: m => m.orderId, mapsTo: 'orderId', ifRunning: 'continue' },
        // @ts-expect-error address may be missing
        (_message: Message, state: OrderState) => ({
          address: state.address.trim()
        })
      )
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it('should leave the parameters of a start without a mapping last', () => {
    // Code that wraps startedBy may read them, and the compiler takes those of the last overload
    type StartedBy = FunctionWorkflow<OrderState>['startedBy']
    assertType<IsSame<Parameters<StartedBy>['length'], 2>>()
    assertType<
      IsSame<
        Parameters<
          WorkflowMapper<OrderState, OrderWorkflow>['startedBy']
        >['length'],
        2
      >
    >()
    expect(workflow.startedBy).toBeInstanceOf(Function)
  })

  it('should reject mappings that would fail or never match', () => {
    const checks = () => {
      const handler = () => undefined
      // @ts-expect-error ifRunning has no default
      workflow.startedBy(PlaceOrder, byOrderId, handler)
      // @ts-expect-error ifRunning has no default
      mapper.startedBy(PlaceOrder, 'pay', byOrderId)
      workflow.startedBy(
        PlaceOrder,
        // @ts-expect-error restart isn't something it can do
        { ...byOrderId, ifRunning: 'restart' },
        handler
      )
      workflow.startedBy(
        PlaceOrder,
        // @ts-expect-error ifcompleted is misspelt
        { ...byOrderId, ifRunning: 'ignore', ifcompleted: 'startNew' },
        handler
      )
      mapper.startedBy(
        PlaceOrder,
        'pay',
        // @ts-expect-error ifNotFound is an option of when()
        { ...byOrderId, ifRunning: 'ignore', ifNotFound: 'retry' }
      )
      workflow.startedBy(
        PlaceOrder,
        {
          // @ts-expect-error orderId is a string, which a number never matches
          lookup: message => message.line,
          mapsTo: 'orderId',
          ifRunning: 'ignore'
        },
        handler
      )
      workflow.startedBy(
        PlaceOrder,
        {
          // @ts-expect-error a message without a key would be dead-lettered
          lookup: message => message.customerId,
          mapsTo: 'orderId',
          ifRunning: 'ignore'
        },
        handler
      )
      workflow.startedBy(
        PlaceOrder,
        {
          lookup: message => message.orderId,
          // @ts-expect-error ordrId isn't a field of the state
          mapsTo: 'ordrId',
          ifRunning: 'ignore'
        },
        handler
      )
      workflow.startedBy(
        PlaceOrder,
        {
          lookup: message => message.orderId,
          // @ts-expect-error the bus sets $workflowId
          mapsTo: '$workflowId',
          ifRunning: 'ignore'
        },
        handler
      )
      const mayBeMissing: MessageWorkflowMapping<Message, OrderState> = {
        lookup: () => undefined,
        mapsTo: 'orderId'
      }
      workflow.startedBy(
        PlaceOrder,
        // @ts-expect-error the annotation says that lookup may return undefined
        { ...mayBeMissing, ifRunning: 'ignore' },
        handler
      )
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it("should reject a handler that takes the full state with ifRunning: 'continue'", () => {
    const checks = () => {
      workflow.startedBy(
        PlaceOrder,
        { ...byOrderId, ifRunning: 'continue' },
        // @ts-expect-error address may be missing
        (_message: Message, state: OrderState) => ({
          address: state.address.trim()
        })
      )
      mapper.startedBy(
        PlaceOrder,
        // @ts-expect-error address may be missing
        'takesFullState',
        { ...byOrderId, ifRunning: 'continue' }
      )
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it('should reject a misspelt ifNotFound, but no other name that compiled before', () => {
    const checks = () => {
      const handler = () => undefined
      const note = 'compiled before'
      workflow.when(PayOrder, { ...byOrderId, note }, handler)
      mapper.when(PayOrder, 'pay', { ...byOrderId, note })
      workflow.when(
        PayOrder,
        // @ts-expect-error ifnotFound is misspelt
        { ...byOrderId, ifnotFound: 'retry' },
        handler
      )
      // @ts-expect-error ifMissing doesn't exist
      mapper.when(PayOrder, 'pay', { ...byOrderId, ifMissing: 'retry' })
    }
    expect(checks).toBeInstanceOf(Function)
  })

  it('should give lookup the typed attributes', () => {
    const checks = () =>
      workflow.startedBy(
        PlaceOrder,
        {
          lookup: (
            _message,
            attributes: MessageAttributes<{ tenant: string }>
          ) => attributes.attributes.tenant,
          mapsTo: 'orderId',
          ifRunning: 'ignore'
        },
        () => undefined
      )
    expect(checks).toBeInstanceOf(Function)
  })
})
