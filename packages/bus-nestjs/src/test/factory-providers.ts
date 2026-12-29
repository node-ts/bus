import { Handler, Workflow, WorkflowMapper } from '@node-ts/bus-core'
import { BusHandler } from '../bus-handler'
import { BusWorkflow } from '../bus-workflow'
import { FulfilmentState } from './fulfilment-state'
import { MessageScope } from './handlers'
import { OrderPlaced } from './order-placed'
import { Recorder } from './recorder'

/**
 * A decorated handler provided by a factory under its class token
 */
export class ScopedFactoryHandler implements Handler<OrderPlaced> {
  constructor(private readonly recorder: Recorder) {}

  get messageType() {
    return OrderPlaced
  }

  async handle(event: OrderPlaced): Promise<void> {
    this.recorder.record({
      by: ScopedFactoryHandler.name,
      message: event,
      detail: this
    })
  }
}
BusHandler()(ScopedFactoryHandler)

/**
 * A decorated workflow provided by a factory under its class token
 */
export class ScopedFactoryWorkflow extends Workflow<FulfilmentState> {
  constructor(private readonly recorder: Recorder) {
    super()
  }

  configureWorkflow(
    mapper: WorkflowMapper<FulfilmentState, ScopedFactoryWorkflow>
  ): void {
    mapper.withState(FulfilmentState).startedBy(OrderPlaced, 'start')
  }

  async start(event: OrderPlaced): Promise<Partial<FulfilmentState>> {
    this.recorder.record({
      by: ScopedFactoryWorkflow.name,
      message: event,
      detail: this
    })
    return { orderId: event.orderId }
  }
}
BusWorkflow()(ScopedFactoryWorkflow)

/**
 * A decorated handler whose default-scope factory injects a request-scoped provider
 */
export class InjectedScopeFactoryHandler implements Handler<OrderPlaced> {
  constructor(
    private readonly recorder: Recorder,
    private readonly scope: MessageScope
  ) {}

  get messageType() {
    return OrderPlaced
  }

  async handle(event: OrderPlaced): Promise<void> {
    this.recorder.record({
      by: InjectedScopeFactoryHandler.name,
      message: event,
      detail: this.scope
    })
  }
}
BusHandler()(InjectedScopeFactoryHandler)

/**
 * A decorated workflow whose default-scope factory injects a request-scoped provider
 */
export class InjectedScopeFactoryWorkflow extends Workflow<FulfilmentState> {
  constructor(
    private readonly recorder: Recorder,
    private readonly scope: MessageScope
  ) {
    super()
  }

  configureWorkflow(
    mapper: WorkflowMapper<FulfilmentState, InjectedScopeFactoryWorkflow>
  ): void {
    mapper.withState(FulfilmentState).startedBy(OrderPlaced, 'start')
  }

  async start(event: OrderPlaced): Promise<Partial<FulfilmentState>> {
    this.recorder.record({
      by: InjectedScopeFactoryWorkflow.name,
      message: event,
      detail: this.scope
    })
    return { orderId: event.orderId }
  }
}
BusWorkflow()(InjectedScopeFactoryWorkflow)

/**
 * A decorated handler registered with a named bus, provided by a factory
 */
export class BillingFactoryHandler implements Handler<OrderPlaced> {
  constructor(private readonly recorder: Recorder) {}

  get messageType() {
    return OrderPlaced
  }

  async handle(event: OrderPlaced): Promise<void> {
    this.recorder.record({
      by: BillingFactoryHandler.name,
      message: event
    })
  }
}
BusHandler({ bus: 'billing' })(BillingFactoryHandler)

/**
 * A decorated workflow registered with a named bus, provided by a factory
 */
export class BillingFactoryWorkflow extends Workflow<FulfilmentState> {
  constructor(private readonly recorder: Recorder) {
    super()
  }

  configureWorkflow(
    mapper: WorkflowMapper<FulfilmentState, BillingFactoryWorkflow>
  ): void {
    mapper.withState(FulfilmentState).startedBy(OrderPlaced, 'start')
  }

  async start(event: OrderPlaced): Promise<Partial<FulfilmentState>> {
    this.recorder.record({
      by: BillingFactoryWorkflow.name,
      message: event
    })
    return { orderId: event.orderId }
  }
}
BusWorkflow({ bus: 'billing' })(BillingFactoryWorkflow)
