import 'reflect-metadata'

import {
  defineWorkflow,
  Handler,
  handlerFor,
  Workflow,
  WorkflowMapper,
  WorkflowState
} from '@node-ts/bus-core'
import { Command } from '@node-ts/bus-messages'
import { BusFeature } from './bus-feature'
import { BusHandler } from './bus-handler'
import { BusModule } from './bus-module'
import { BusWorkflow } from './bus-workflow'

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
  constructor(readonly paidAt: Date) {
    super()
  }
}

class PlacedHandler implements Handler<Placed> {
  constructor(private readonly dependency: string) {}
  get messageType() {
    return Placed
  }
  handle(_message: Placed) {
    return this.dependency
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

class OrderState extends WorkflowState {
  $name = 'order-state'
  orderId: string
}

class PlacedWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<OrderState, PlacedWorkflow>) {
    mapper.withState(OrderState).startedBy(Placed, 'start')
  }
  start(message: Placed) {
    return { orderId: message.orderId }
  }
}

class PaidWorkflow extends Workflow<OrderState> {
  configureWorkflow(mapper: WorkflowMapper<OrderState, PaidWorkflow>) {
    mapper.withState(OrderState).startedBy(Paid, 'start')
  }
  start(message: Paid) {
    return { orderId: message.paidAt.toISOString() }
  }
}

const placed = handlerFor(Placed, () => undefined)
const paid = handlerFor(Paid, () => undefined)
const placedWorkflow = (prefix: string) =>
  defineWorkflow(OrderState).startedBy(Placed, m => ({
    orderId: prefix + m.orderId
  }))
const paidWorkflow = (orderId: string) =>
  defineWorkflow(OrderState).startedBy(Paid, () => ({ orderId }))

/**
 * Only the compiler checks these, and ts-jest fails on an `@ts-expect-error` that finds no error
 */
const compiles = (_: () => void): void => expect(_).toBeInstanceOf(Function)

describe('generatedTypes', () => {
  describe("when it isn't set", () => {
    it('should accept messages and workflow state that JSON restores', () => {
      compiles(() => {
        BusHandler()(PlacedHandler)
        BusHandler({ bus: 'billing' })(PlacedHandler)
        BusWorkflow()(PlacedWorkflow)
        BusModule.forFeature({
          handlers: [placed, PlacedHandler],
          workflows: [PlacedWorkflow, placedWorkflow('a')]
        })
        BusModule.forFeature({ workflows: [PlacedWorkflow] })
        BusModule.forFeature({ bus: 'billing', handlers: [] })
        BusModule.forFeatureAsync({
          inject: [String],
          useFactory: (prefix: string) => ({
            handlers: [placed],
            workflows: [placedWorkflow(prefix)]
          })
        })
        BusModule.forFeatureAsync({
          inject: [String],
          useFactory: async (prefix: string) => ({
            handlers: [placed, PlacedHandler],
            workflows: [placedWorkflow(prefix), PlacedWorkflow]
          })
        })
      })
    })

    it('should reject those that JSON does not restore', () => {
      compiles(() => {
        // @ts-expect-error paidAt is a Date
        BusHandler()(PaidHandler)
        // @ts-expect-error the workflow handles a Date
        BusWorkflow({ bus: 'billing' })(PaidWorkflow)
        // @ts-expect-error one of the handlers
        BusModule.forFeature({ handlers: [placed, PaidHandler] })
        // @ts-expect-error the workflow
        BusModule.forFeature({ workflows: [PaidWorkflow] })
        // @ts-expect-error a handler the factory returns
        BusModule.forFeatureAsync({
          inject: [String],
          useFactory: (prefix: string) => ({
            handlers: [paid],
            workflows: [placedWorkflow(prefix)]
          })
        })
        // @ts-expect-error a workflow the factory resolves
        BusModule.forFeatureAsync({
          inject: [String],
          useFactory: async (id: string) => ({ workflows: [paidWorkflow(id)] })
        })
      })
    })

    it('should reject a feature whose type no longer says what it handles', () => {
      compiles(() => {
        const feature: BusFeature = { handlers: [paid] }
        // @ts-expect-error BusFeature hides the messages
        BusModule.forFeature(feature)
      })
    })
  })

  describe("when it's set", () => {
    it('should accept every handler and workflow', () => {
      compiles(() => {
        const feature: BusFeature = { handlers: [paid] }
        BusHandler({ generatedTypes: true })(PaidHandler)
        BusWorkflow({ bus: 'billing', generatedTypes: true })(PaidWorkflow)
        BusModule.forFeature({ ...feature, generatedTypes: true })
        BusModule.forFeature({
          generatedTypes: true,
          handlers: [placed, paid, PaidHandler],
          workflows: [PaidWorkflow, paidWorkflow('1')]
        })
        BusModule.forFeatureAsync({
          generatedTypes: true,
          inject: [String],
          useFactory: async (id: string) => ({
            handlers: [placed, paid],
            workflows: [paidWorkflow(id)]
          })
        })
      })
    })

    it('should only decorate handlers and workflows', () => {
      compiles(() => {
        class NotAHandler {}
        // @ts-expect-error it has no messageType or handle()
        BusHandler()(NotAHandler)
        // @ts-expect-error nor with generatedTypes
        BusHandler({ generatedTypes: true })(NotAHandler)
        // @ts-expect-error it doesn't extend Workflow
        BusWorkflow({ generatedTypes: true })(NotAHandler)
      })
    })
  })
})
