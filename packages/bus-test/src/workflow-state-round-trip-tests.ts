import {
  Bus,
  BusInstance,
  deadLetter,
  defineWorkflow,
  InMemoryQueue,
  Persistence,
  Workflow,
  WorkflowMapper,
  WorkflowStateVersionConflict
} from '@node-ts/bus-core'
import { randomInt, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  messageTypes,
  TestAddress,
  TestContinueRoundTripWorkflow,
  TestCustomer,
  TestFindLookupWorkflow,
  TestFindWorkflowById,
  TestFunctionRoundTripWorkflowState,
  TestGeoPoint,
  TestLookupWorkflowState,
  TestRoundTripWorkflowState,
  TestStartLookupWorkflow,
  TestStartRoundTripWorkflow
} from './helpers'
import { createTestRoundTripCommand } from './message-round-trip-cases'
import { RecordingLogger } from './recording-logger'

/**
 * A suite that starts a class workflow and a workflow declared with `defineWorkflow`, each with state that has
 * nested types (Dates, class instances several levels deep and arrays of Dates), then checks the state the next
 * handler of each reads back from the persistence has its types restored. The bus provisions with `bus.provision()`,
 * then initializes without provisioning, so `initialize()` only checks that what `provision()` created exists.
 *
 * It also checks which workflow instances a message finds by a field of their state: those whose field has the same
 * value and type, so that `5` doesn't find `'5'`, and none for a value that isn't a string, number, bigint, boolean or
 * Date.
 *
 * Saving state that was saved elsewhere since it was read must throw bus-core's `WorkflowStateVersionConflict`, and
 * nothing logged may hold what's in the state.
 * @param persistence A fully configured persistence that's the subject under test. It's disposed when
 * the suite's bus is disposed, unless another bus that uses it is still running.
 */
export const workflowStateRoundTripTests = (persistence: Persistence): void => {
  const events = new EventEmitter()
  let readClassState: TestRoundTripWorkflowState | undefined
  let readFunctionState: TestFunctionRoundTripWorkflowState | undefined
  let bus: BusInstance

  class TestRoundTripWorkflow extends Workflow<TestRoundTripWorkflowState> {
    configureWorkflow(
      mapper: WorkflowMapper<TestRoundTripWorkflowState, TestRoundTripWorkflow>
    ): void {
      mapper
        .withState(TestRoundTripWorkflowState)
        .startedBy(TestStartRoundTripWorkflow, 'start')
        .when(TestContinueRoundTripWorkflow, 'continue', {
          lookup: message => message.orderId,
          mapsTo: 'orderId'
        })
    }

    start({
      orderId,
      startedAt,
      customer
    }: TestStartRoundTripWorkflow): Partial<TestRoundTripWorkflowState> {
      events.emit('class-started')
      return { orderId, startedAt, customer, checkpoints: [startedAt] }
    }

    continue(
      _: TestContinueRoundTripWorkflow,
      state: TestRoundTripWorkflowState
    ): Partial<TestRoundTripWorkflowState> {
      readClassState = state
      events.emit('class-continued')
      return this.completeWorkflow()
    }
  }

  const testFunctionRoundTripWorkflow = defineWorkflow(
    TestFunctionRoundTripWorkflowState
  )
    .startedBy(
      TestStartRoundTripWorkflow,
      ({ orderId, startedAt, customer }) => {
        events.emit('function-started')
        return { orderId, startedAt, customer, checkpoints: [startedAt] }
      }
    )
    .when(
      TestContinueRoundTripWorkflow,
      { lookup: message => message.orderId, mapsTo: 'orderId' },
      (_message, state, ctx) => {
        readFunctionState = state
        events.emit('function-continued')
        return ctx.complete()
      }
    )

  /**
   * The value in the state of each workflow instance that handled a lookup, by the `lookupId` of the message
   */
  const found = new Map<string, unknown[]>()
  const addFound = (lookupId: string, { value }: TestLookupWorkflowState) => {
    found.set(lookupId, [...(found.get(lookupId) ?? []), value])
  }
  const testLookupWorkflow = defineWorkflow(TestLookupWorkflowState)
    .startedBy(TestStartLookupWorkflow, ({ value }) => ({ value }))
    .when(
      TestFindLookupWorkflow,
      {
        // The message can hold any value, as one from another service could
        lookup: message => message.value as string,
        mapsTo: 'value'
      },
      ({ lookupId }, state) => addFound(lookupId, state)
    )
    .when(TestFindWorkflowById, ({ lookupId }, state) =>
      addFound(lookupId, state)
    )
  const queue = new InMemoryQueue()
  const logger = new RecordingLogger()

  const once = (event: string) =>
    new Promise(resolve => events.once(event, resolve))

  describe('when workflow state makes a round trip through the persistence', () => {
    const { customer } = createTestRoundTripCommand()
    const start = Object.assign(new TestStartRoundTripWorkflow(), {
      orderId: randomUUID(),
      startedAt: new Date('2022-06-07T08:09:10.011Z'),
      customer
    })

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(logger.factory)
        .withMessageTypes(messageTypes)
        .withTransport(queue)
        .withPersistence(persistence)
        .withWorkflow(TestRoundTripWorkflow)
        .withWorkflow(testFunctionRoundTripWorkflow)
        .withWorkflow(testLookupWorkflow)
        .withRecoverability(() => deadLetter())
        .build()
      // Provisioned as a deploy would, so initialize() only checks the tables or collections exist
      await bus.provision()
      await bus.initialize()
      await bus.start()

      // The bus handles one message at a time, so the state is saved before the next one is read
      const started = Promise.all([
        once('class-started'),
        once('function-started')
      ])
      const continued = Promise.all([
        once('class-continued'),
        once('function-continued')
      ])
      await bus.send(start)
      await started
      await bus.send(
        Object.assign(new TestContinueRoundTripWorkflow(), {
          orderId: start.orderId
        })
      )
      await continued
    })

    afterAll(async () => bus.dispose())

    const stateTests = (
      readState: () =>
        TestRoundTripWorkflowState | TestFunctionRoundTripWorkflowState,
      name: string
    ) => {
      it('should read back plain fields', () => {
        const state = readState()
        expect(state.orderId).toEqual(start.orderId)
        expect(state.$name).toEqual(name)
      })

      it('should restore a Date field', () => {
        const state = readState()
        expect(state.startedAt).toBeInstanceOf(Date)
        expect(state.startedAt.getTime()).toEqual(start.startedAt.getTime())
      })

      it('should restore nested class instances several levels deep', () => {
        const state = readState()
        expect(state.customer).toBeInstanceOf(TestCustomer)
        expect(state.customer.joinedAt).toBeInstanceOf(Date)
        expect(state.customer.address).toBeInstanceOf(TestAddress)
        expect(state.customer.address.location).toBeInstanceOf(TestGeoPoint)
        expect(state.customer.address.location.surveyedAt).toBeInstanceOf(Date)
        expect(state.customer.address.location.coordinates).toEqual(
          customer.address.location.coordinates
        )
        expect(state.customer.previousAddresses[0]).toBeInstanceOf(TestAddress)
      })

      it('should restore arrays of Dates', () => {
        const state = readState()
        expect(state.checkpoints).toHaveLength(1)
        expect(state.checkpoints[0]).toBeInstanceOf(Date)
        expect(state.checkpoints[0].getTime()).toEqual(
          start.startedAt.getTime()
        )
      })
    }

    describe('with a class workflow', () => {
      stateTests(() => readClassState!, TestRoundTripWorkflowState.NAME)
    })

    describe('with a workflow declared with defineWorkflow', () => {
      stateTests(
        () => readFunctionState!,
        TestFunctionRoundTripWorkflowState.NAME
      )
    })

    describe('and messages look workflow state up by a field', () => {
      const text = randomUUID()
      // Unique to a run, as the persistence may keep the state of earlier ones
      const number = randomInt(2 ** 40)
      const bigint = BigInt(number) * 2n ** 60n
      const date = new Date(number)
      const list = [text]
      const object = { text }
      const lookups: {
        lookupId: string
        value: unknown
        expected: unknown[]
      }[] = [
        { lookupId: 'a string', value: text, expected: [text] },
        { lookupId: 'a number', value: number, expected: [number] },
        {
          lookupId: 'the digits of the number',
          value: String(number),
          expected: [String(number)]
        },
        {
          lookupId: 'a number written with an exponent',
          value: number * 1e21,
          expected: [number * 1e21]
        },
        {
          lookupId: 'a fraction',
          value: number / 1e21,
          expected: [number / 1e21]
        },
        // Stored as strings, which they're read as from a field typed unknown
        {
          lookupId: 'a bigint',
          value: bigint,
          expected: [bigint.toString()]
        },
        { lookupId: 'a Date', value: date, expected: [date.toISOString()] },
        { lookupId: 'an array', value: list, expected: [] },
        { lookupId: 'an object', value: object, expected: [] },
        { lookupId: 'a Map', value: new Map([['text', text]]), expected: [] },
        { lookupId: 'NaN', value: NaN, expected: [] },
        { lookupId: 'a NUL character', value: `${text}\0`, expected: [] }
      ]
      const isBoolean = (value: unknown) => typeof value === 'boolean'

      beforeAll(async () => {
        const values = [
          text,
          number,
          String(number),
          number * 1e21,
          number / 1e21,
          bigint,
          date,
          list,
          object,
          true,
          'true',
          null
        ]
        for (const value of values) {
          await bus.send(
            Object.assign(new TestStartLookupWorkflow(), { value })
          )
        }
        for (const { lookupId, value } of [
          ...lookups,
          { lookupId: 'true', value: true }
        ]) {
          await bus.send(
            Object.assign(new TestFindLookupWorkflow(), { lookupId, value })
          )
        }
        for (const workflowId of [list, object, number]) {
          await bus.send(
            Object.assign(new TestFindWorkflowById(), {
              lookupId: 'a workflowId that is not a string'
            }),
            {
              stickyAttributes: { workflowId: workflowId as unknown as string }
            }
          )
        }
        await queue.idle()
      })

      it.each(lookups)(
        'should only find state with the same value and type for $lookupId',
        ({ lookupId, expected }) => {
          expect(found.get(lookupId) ?? []).toEqual(expected)
        }
      )

      it('should only find state with a boolean for a boolean', () => {
        const values = found.get('true')!
        expect(values.length).toBeGreaterThan(0)
        expect(values.every(isBoolean)).toEqual(true)
      })

      it('should find no state for a workflowId that is not a string', () => {
        expect(found.has('a workflowId that is not a string')).toEqual(false)
      })

      it('should not fail any of the messages', () => {
        expect(queue.deadLetterQueue).toEqual([])
      })

      it('should not log the value', () => {
        expect(logger.logs).not.toEqual([])
        expect(logger.holding(text)).toEqual([])
      })
    })

    describe('and state is saved that was saved elsewhere since it was read', () => {
      const errors: unknown[] = []

      beforeAll(async () => {
        const [state] = await persistence.getWorkflowState({
          workflowStateType: TestRoundTripWorkflowState,
          field: 'orderId',
          value: start.orderId,
          includeCompleted: true
        })
        await persistence.saveWorkflowState(state)
        const neverSaved = { ...state, $workflowId: randomUUID() }
        for (const stale of [state, neverSaved]) {
          try {
            await persistence.saveWorkflowState(stale)
          } catch (error) {
            errors.push(error)
          }
        }
      })

      it('should throw WorkflowStateVersionConflict, as it should for state that is not stored', () => {
        expect(errors).toHaveLength(2)
        errors.forEach(error =>
          expect(error).toBeInstanceOf(WorkflowStateVersionConflict)
        )
      })

      it('should not log what is in the state', () => {
        expect(logger.holding(start.orderId)).toEqual([])
      })
    })
  })
}
