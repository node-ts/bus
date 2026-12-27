import { randomUUID } from 'node:crypto'
import { It, Mock, Times } from 'typemoq'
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
        value: true as unknown as string,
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
})
