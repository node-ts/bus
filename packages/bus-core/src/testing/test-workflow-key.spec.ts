import { Command, defineCommand } from '@node-ts/bus-messages'
import {
  defineWorkflow,
  StartingWorkflowState,
  Workflow,
  WorkflowInstanceNotFound,
  WorkflowKeyChanged,
  WorkflowKeyInvalid,
  WorkflowKeyMisconfigured,
  WorkflowMapper,
  WorkflowStartMapping,
  WorkflowState,
  WorkflowStatus
} from '../workflow'
import { testWorkflow } from './test-workflow'

class RentalState extends WorkflowState {
  static NAME = '@node-ts/bus-core/test-workflow-key-rental-state'
  $name = RentalState.NAME

  bikeId: string
  isPaid?: boolean
  isCollected?: boolean
}

const PayRental = defineCommand(
  '@node-ts/bus-core/test-workflow-key-pay-rental'
)<{ bikeId: string }>()
const CollectBike = defineCommand(
  '@node-ts/bus-core/test-workflow-key-collect-bike'
)<{ bikeId: string }>()
const ReturnBike = defineCommand(
  '@node-ts/bus-core/test-workflow-key-return-bike'
)<{ bikeId: string }>()
const SwapBike = defineCommand(
  '@node-ts/bus-core/test-workflow-key-swap-bike'
)<{ bikeId: string }>()
const ReportLate = defineCommand(
  '@node-ts/bus-core/test-workflow-key-report-late'
)<{ bikeId: string }>()

type Options = Pick<WorkflowStartMapping, 'ifRunning' | 'ifCompleted'>

const byBikeId = {
  lookup: ({ bikeId }: { bikeId: string }) => bikeId,
  mapsTo: 'bikeId'
} as const

const createFunctionWorkflow = (options: Options) =>
  defineWorkflow(RentalState)
    .startedBy(
      PayRental,
      { ...byBikeId, ...options },
      async ({ bikeId }, _state: Partial<RentalState>, ctx) => {
        await ctx.send(ReportLate({ bikeId }), { deliverAfter: 1_000 })
        return { isPaid: true }
      }
    )
    .startedBy(CollectBike, { ...byBikeId, ...options }, () => ({
      isCollected: true
    }))
    .when(ReturnBike, { ...byBikeId, ifNotFound: 'retry' }, (_m, _s, ctx) =>
      ctx.complete()
    )
    .when(SwapBike, byBikeId, () => ({ bikeId: 'another' }))
    .when(ReportLate, { ...byBikeId, ifNotFound: 'retry' }, () => undefined)

type StartingRental = StartingWorkflowState<RentalState, 'bikeId'>

const createClassWorkflow = (options: Options) =>
  class RentalWorkflow extends Workflow<RentalState> {
    configureWorkflow(
      mapper: WorkflowMapper<RentalState, RentalWorkflow>
    ): void {
      mapper
        .withState(RentalState)
        .startedBy(PayRental, 'pay', { ...byBikeId, ...options })
        .startedBy(CollectBike, 'collect', { ...byBikeId, ...options })
        .when(ReturnBike, 'return', { ...byBikeId, ifNotFound: 'retry' })
        .when(SwapBike, 'swap', byBikeId)
    }

    pay(_message: Command, _state: StartingRental) {
      return { isPaid: true }
    }

    collect(_message: Command, _state: StartingRental) {
      return { isCollected: true }
    }

    return() {
      return this.completeWorkflow()
    }

    swap() {
      return { bikeId: 'another' }
    }
  }

describe('testWorkflow', () => {
  describe.each([
    [
      'a class workflow',
      (options: Options) => testWorkflow(createClassWorkflow(options))
    ],
    [
      'a workflow declared with defineWorkflow',
      (options: Options) => testWorkflow(createFunctionWorkflow(options))
    ]
  ])('with %s that is started by a key', (_, createScenario) => {
    const pay = PayRental({ bikeId: '1' })
    const collect = CollectBike({ bikeId: '1' })
    const giveBack = ReturnBike({ bikeId: '1' })

    it('should start an instance that has the key', async () => {
      const { state, handled } = await createScenario({
        ifRunning: 'ignore'
      }).when(pay)
      expect(handled).toEqual(true)
      expect(state).toMatchObject({ bikeId: '1', isPaid: true, $version: 1 })
    })

    it("should continue the instance with ifRunning: 'continue'", async () => {
      const sut = createScenario({ ifRunning: 'continue' })
      const first = await sut.when(collect)
      const second = await sut.when(pay)
      expect(second.handled).toEqual(true)
      expect(second.state).toMatchObject({
        $workflowId: first.state!.$workflowId,
        $version: 2,
        isPaid: true,
        isCollected: true
      })
    })

    it("should not handle the message with ifRunning: 'ignore'", async () => {
      const sut = createScenario({ ifRunning: 'ignore' })
      const first = await sut.when(collect)
      const second = await sut.when(pay)
      expect(second.handled).toEqual(false)
      expect(sut.state).toBe(first.state)
    })

    it('should not start a completed instance again', async () => {
      const sut = createScenario({ ifRunning: 'continue' })
      await sut.when(pay)
      await sut.when(giveBack)
      const { handled, status } = await sut.when(pay)
      expect(handled).toEqual(false)
      expect(status).toEqual(WorkflowStatus.Complete)
    })

    it("should start another with ifCompleted: 'startNew'", async () => {
      const sut = createScenario({
        ifRunning: 'ignore',
        ifCompleted: 'startNew'
      })
      const first = await sut.when(pay)
      await sut.when(giveBack)
      const second = await sut.when(collect)
      expect(second.state).toMatchObject({ bikeId: '1', $version: 1 })
      expect(second.state).not.toHaveProperty('isPaid')
      expect(second.state!.$workflowId).not.toEqual(first.state!.$workflowId)
    })

    it('should start another for another key', async () => {
      const sut = createScenario({ ifRunning: 'ignore' })
      await sut.when(pay)
      const { state } = await sut.when(PayRental({ bikeId: '2' }))
      expect(state).toMatchObject({ bikeId: '2', $version: 1 })
    })

    it('should throw for a message without a key', async () => {
      const sut = createScenario({ ifRunning: 'ignore' })
      await expect(sut.when(PayRental({ bikeId: '' }))).rejects.toThrow(
        WorkflowKeyInvalid
      )
      expect(sut.state).toBeUndefined()
    })

    it('should throw when a handler changes the key', async () => {
      const sut = createScenario({ ifRunning: 'ignore' })
      await sut.when(pay)
      await expect(sut.when(SwapBike({ bikeId: '1' }))).rejects.toThrow(
        WorkflowKeyChanged
      )
      expect(sut.state).toMatchObject({ bikeId: '1' })
    })

    it("should throw for a message with ifNotFound: 'retry' that finds no instance", async () => {
      const sut = createScenario({ ifRunning: 'ignore' })
      await expect(sut.when(giveBack)).rejects.toThrow(WorkflowInstanceNotFound)
      await sut.when(pay)
      await sut.when(giveBack)
      // The bus drops a late one
      expect((await sut.when(giveBack)).handled).toEqual(false)
    })

    it("should drop a message with ifNotFound: 'retry' whose value is never a key", async () => {
      const sut = createScenario({ ifRunning: 'ignore' })
      const { handled } = await sut.when(
        ReturnBike({ bikeId: 'x'.repeat(513) })
      )
      expect(handled).toEqual(false)
    })

    it('should throw when the mappings cannot be used', () => {
      expect(() => createScenario({ ifRunning: undefined as never })).toThrow(
        WorkflowKeyMisconfigured
      )
    })
  })

  describe('when time passes and a scheduled message finds no instance yet', () => {
    it('should keep it scheduled, as the bus would retry it', async () => {
      const sut = testWorkflow(createFunctionWorkflow({ ifRunning: 'ignore' }))
      await sut.when(PayRental({ bikeId: '1' }))
      // The scenario follows the new instance, so the message for the first finds none
      await sut.when(CollectBike({ bikeId: '2' }))
      await expect(sut.advanceTime(1_000)).rejects.toThrow(
        WorkflowInstanceNotFound
      )
      expect(sut.scheduled).toHaveLength(1)
    })
  })
})
