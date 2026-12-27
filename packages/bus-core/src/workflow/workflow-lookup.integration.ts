import { randomUUID } from 'node:crypto'
import { It, Mock, Times } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { Bus, BusInstance } from '../service-bus'
import { testMessageTypes } from '../test'
import { InMemoryQueue } from '../transport'
import { InMemoryPersistence } from './persistence'
import {
  testFunctionTimeoutWorkflow,
  TestFunctionTimeoutWorkflowState,
  TestPaymentReceived
} from './test'
import { WorkflowStatus } from './workflow-state'

describe('Workflow lookup', () => {
  describe('when the lookup of a message has no value', () => {
    const noValues: unknown[] = [undefined, null, '']
    const logger = Mock.ofType<Logger>()
    const persistence = new InMemoryPersistence()
    const queue = new InMemoryQueue()
    let bus: BusInstance

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(() => logger.object)
        .withMessageTypes(testMessageTypes)
        .withTransport(queue)
        .withPersistence(persistence)
        .withWorkflow(testFunctionTimeoutWorkflow)
        .build()
      await bus.initialize()
      for (const orderId of noValues) {
        for (const $status of [
          WorkflowStatus.Running,
          WorkflowStatus.Complete
        ]) {
          await persistence.saveWorkflowState(
            Object.assign(new TestFunctionTimeoutWorkflowState(), {
              $workflowId: randomUUID(),
              $status,
              $version: 0,
              orderId,
              paid: false
            })
          )
        }
      }
      await bus.start()
      for (const orderId of noValues) {
        await bus.send(TestPaymentReceived({ orderId: orderId as string }))
      }
      await queue.idle()
    })

    afterAll(async () => bus.dispose())

    it('should handle no instance, not even one whose field has no value', async () => {
      const paid = await persistence.getWorkflowState({
        workflowStateType: TestFunctionTimeoutWorkflowState,
        field: 'paid',
        value: true,
        includeCompleted: true
      })
      expect(paid).toEqual([])
    })

    it('should warn that no instance was found, rather than say that one had completed', () => {
      logger.verify(
        l =>
          l.warn(
            'No workflow instance found for message. Ignoring.',
            It.isAny()
          ),
        Times.exactly(noValues.length)
      )
    })
  })

  describe('when the lookup of a message returns a value that is not a string, number, bigint, boolean or Date', () => {
    const values: unknown[] = [['order-1'], { id: 'order-1' }, NaN]
    const logger = Mock.ofType<Logger>()
    const persistence = new InMemoryPersistence()
    const queue = new InMemoryQueue()
    const handledByOthers: unknown[] = []
    let bus: BusInstance

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(() => logger.object)
        .withMessageTypes(testMessageTypes)
        .withTransport(queue)
        .withPersistence(persistence)
        .withWorkflow(testFunctionTimeoutWorkflow)
        .withHandler(
          handlerFor(TestPaymentReceived, ({ orderId }) => {
            handledByOthers.push(orderId)
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      for (const orderId of values) {
        await bus.send(TestPaymentReceived({ orderId: orderId as string }))
      }
      await queue.idle()
    })

    afterAll(async () => bus.dispose())

    it('should warn with the type of each value and the field it maps to, but not the value', () => {
      for (const lookupValueType of ['Array', 'Object', 'number']) {
        logger.verify(
          l =>
            l.warn(
              "A workflow message's lookup value has a type that no workflow instance is found by. Ignoring.",
              It.is<Record<string, unknown>>(
                context =>
                  context.lookupValueType === lookupValueType &&
                  context.lookupValue === undefined &&
                  String(context.help).includes(
                    `returned a value of type ${lookupValueType} to match against orderId.`
                  )
              )
            ),
          Times.once()
        )
      }
    })

    it('should still run the other handlers of the message, and not retry it', () => {
      expect(handledByOthers).toEqual(values)
      expect(queue.deadLetterQueueDepth).toEqual(0)
    })
  })
})
