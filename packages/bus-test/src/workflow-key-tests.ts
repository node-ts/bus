import {
  Bus,
  BusInstance,
  ClassConstructor,
  handlerFor,
  InMemoryQueue,
  InsertWorkflowStateOptions,
  Persistence,
  PersistenceTransaction,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  sleep,
  WorkflowKeyConflict,
  WorkflowKeyHeld,
  WorkflowState,
  WorkflowStatus
} from '@node-ts/bus-core'
import { Command } from '@node-ts/bus-messages'
import { createHash, randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import {
  createKeyedWorkflows,
  DISCARDED,
  FinishKeyedWork,
  KeyedAuditState,
  KeyedJobState,
  KeyedOrderState,
  KeyedRoundState,
  PayKeyedOrder,
  PlaceKeyedOrder,
  StartKeyedJob,
  StartKeyedRound,
  TestKey
} from './keyed-workflows'
import { RecordingLogger } from './recording-logger'

/**
 * How many messages each of the suite's buses handles at once. Fewer than the connections that a pool usually has, since
 * with `withOutbox()` each takes one.
 */
const CONCURRENCY = 8

/**
 * How long handlers that are to run at once wait for each other
 */
const MEET_TIMEOUT_MS = 1_000

const FAILS_ONCE = 'fails-once'

/**
 * The most time a start may wait for a key that a transaction holds, with some to spare on a busy machine
 */
const HELD_KEY_LIMIT_MS = 5_000

/**
 * What the suite can only do with the adapter's help
 */
export interface WorkflowKeyTestOptions {
  /**
   * Has the database begin to build the index that keeps the keys of a workflow unique, and not finish it until the function
   * that's returned is called, which waits until it's done. Leave it out for a database that never shows an unfinished
   * index, or one whose build can't be held up.
   * @param store the name that `createPersistence` was given
   * @param plan what's to be provisioned for the workflow, of which only what its key needs is missing
   */
  holdIndexBuild?: (
    store: string,
    plan: ProvisioningPlan
  ) => Promise<() => Promise<void>>
}

/**
 * What every text key of the suite starts with, to find it in logs
 */
const KEY_PREFIX = `confidential-${randomUUID()}`

const HASH = /\b[0-9a-f]{64}\b/

const newKey = (): string => `${KEY_PREFIX}-${randomUUID()}`

/**
 * A suite that checks a persistence can store workflows that are started by a key, for which it implements
 * `insertWorkflowState`: that there's one instance for each key however many messages start it at once and whichever comes
 * first, that a start that fails leaves the key free, what completed instances do, which keys are the same, and that no log
 * or error holds one. It runs two buses that share a store, first without and then with `withOutbox()`, and checks the
 * persistence and its transactions directly, so the persistence needs `beginTransaction` too.
 * @param createPersistence creates a persistence that uses a store of its own for each name it's given. It's called for each
 * bus, so give each its own connections. One that's in memory has to be the same.
 * @param options what the suite needs the adapter for
 * @example
 * describe('MyPersistence', () => {
 *   workflowKeyTests(store => new MyPersistence({ database: store }))
 * })
 */
export const workflowKeyTests = (
  createPersistence: (store: string) => Persistence,
  { holdIndexBuild }: WorkflowKeyTestOptions = {}
): void => {
  describe.each([
    { mode: 'without withOutbox()', store: 'keys', outbox: false },
    { mode: 'with withOutbox()', store: 'keys_outbox', outbox: true }
  ])('when workflows are started by a key $mode', ({ store, outbox }) => {
    jest.setTimeout(60_000)

    const logger = new RecordingLogger()
    const errors: unknown[] = []
    const starts: { key: TestKey; source: string }[] = []
    const failedKeys = new Set<TestKey>()
    const meetings = new Map<
      TestKey,
      { expected: number; all: PromiseWithResolvers<void> }
    >()
    let services: {
      bus: BusInstance
      queue: InMemoryQueue
      persistence: Persistence
    }[] = []

    const createService = () => {
      const queue = new InMemoryQueue({ receiveTimeoutMs: 50 })
      const persistence = createPersistence(store)
      const configuration = Bus.configure()
        .withLogger(logger.factory)
        .withInterruptSignals([])
        .withTransport(queue)
        .withPersistence(persistence)
        .withConcurrency(CONCURRENCY)
        .withHandler(
          handlerFor(StartKeyedJob, ({ key, source }) => {
            if (source === FAILS_ONCE && !failedKeys.has(key)) {
              failedKeys.add(key)
              throw new Error('Failed once')
            }
          })
        )
      createKeyedWorkflows(async (key, source) => {
        starts.push({ key, source })
        const meeting = meetings.get(key)
        if (meeting) {
          if (--meeting.expected === 0) {
            meeting.all.resolve()
          }
          await Promise.race([meeting.all.promise, sleep(MEET_TIMEOUT_MS)])
        }
      }).forEach(workflow => configuration.withWorkflow(workflow))
      const bus = (outbox ? configuration.withOutbox() : configuration).build()
      return { bus, queue, persistence }
    }

    /**
     * Makes the first handlers of a key wait until several have found no instance
     */
    const meet = (key: TestKey, expected: number) =>
      meetings.set(key, { expected, all: Promise.withResolvers<void>() })

    /**
     * Sends messages in turn to each of the buses, all at once, and waits until they're handled
     */
    const sendAtOnce = async (...messages: Command[]) => {
      await Promise.all(
        messages.map(async (message, index) =>
          services[index % services.length].bus.send(message)
        )
      )
      await Promise.all(services.map(async ({ queue }) => queue.idle()))
    }

    const sendInOrder = async (...messages: Command[]) => {
      for (const message of messages) {
        await sendAtOnce(message)
      }
    }

    const statesOf = async <TState extends WorkflowState & { key: TestKey }>(
      workflowStateType: ClassConstructor<TState>,
      key: TestKey
    ): Promise<TState[]> =>
      services[0].persistence.getWorkflowState<TState>({
        workflowStateType,
        field: 'key',
        value: key,
        includeCompleted: true
      })

    const startsOf = (key: TestKey) =>
      starts.filter(start => start.key === key).map(({ source }) => source)

    beforeAll(async () => {
      services = [createService(), createService()]
      await services[0].bus.provision()
      for (const { bus } of services) {
        await bus.initialize()
        await bus.start()
      }
    })

    afterAll(async () => {
      for (const { bus } of services) {
        await bus.dispose()
      }
    })

    describe.each([
      { order: 'one order', messages: [PlaceKeyedOrder, PayKeyedOrder] },
      { order: 'the other order', messages: [PayKeyedOrder, PlaceKeyedOrder] }
    ])(
      'and two messages that start it arrive in $order',
      ({ messages: [first, second] }) => {
        const key = newKey()
        let afterFirst: KeyedOrderState[]
        let afterSecond: KeyedOrderState[]

        beforeAll(async () => {
          await sendInOrder(first({ key }))
          afterFirst = await statesOf(KeyedOrderState, key)
          await sendInOrder(second({ key }))
          afterSecond = await statesOf(KeyedOrderState, key)
        })

        it('should start one instance with its key', () => {
          expect(afterFirst).toHaveLength(1)
          expect(afterFirst[0]).toMatchObject({
            key,
            $status: WorkflowStatus.Running
          })
        })

        it('should continue it with the second', () => {
          expect(afterSecond).toHaveLength(1)
          expect(afterSecond[0]).toMatchObject({
            $workflowId: afterFirst[0].$workflowId,
            $status: WorkflowStatus.Complete,
            isPlaced: true,
            isPaid: true
          })
        })
      }
    )

    describe('and two messages that start it are handled at once by two buses', () => {
      const key = newKey()

      beforeAll(async () => {
        meet(key, 2)
        await sendAtOnce(PlaceKeyedOrder({ key }), PayKeyedOrder({ key }))
      })

      it('should run both as a start, and one again for the instance of the other', () => {
        expect(startsOf(key)).toHaveLength(3)
      })

      it('should keep one instance, with what both changed', async () => {
        const states = await statesOf(KeyedOrderState, key)
        expect(states).toHaveLength(1)
        expect(states[0]).toMatchObject({
          $status: WorkflowStatus.Complete,
          isPlaced: true,
          isPaid: true
        })
      })
    })

    describe('and 20 messages start it at once', () => {
      const key = newKey()

      beforeAll(async () => {
        meet(key, CONCURRENCY)
        await sendAtOnce(
          ...Array.from({ length: 20 }, (_, index) =>
            StartKeyedJob({ key, source: `job-${index}` })
          )
        )
      })

      it('should have started several before one was saved', () => {
        expect(startsOf(key).length).toBeGreaterThan(1)
      })

      it('should keep one instance', async () => {
        const states = await statesOf(KeyedJobState, key)
        expect(states).toHaveLength(1)
        expect(states[0].$status).toEqual(WorkflowStatus.Running)
      })

      it('should dead-letter none', () => {
        expect(services.map(({ queue }) => queue.deadLetterQueueDepth)).toEqual(
          [0, 0]
        )
      })
    })

    describe('and another handler of the message that starts it fails', () => {
      const key = newKey()

      beforeAll(async () =>
        sendInOrder(StartKeyedJob({ key, source: FAILS_ONCE }))
      )

      it('should leave the key free, so the retry starts it', async () => {
        expect(startsOf(key)).toEqual([FAILS_ONCE, FAILS_ONCE])
        expect(await statesOf(KeyedJobState, key)).toHaveLength(1)
      })
    })

    describe('and the instance is discarded as it starts', () => {
      const key = newKey()

      beforeAll(async () =>
        sendInOrder(
          StartKeyedJob({ key, source: DISCARDED }),
          StartKeyedJob({ key, source: 'next' })
        )
      )

      it('should leave the key free for the next', async () => {
        const states = await statesOf(KeyedJobState, key)
        expect(states.map(({ source }) => source)).toEqual(['next'])
      })
    })

    describe('and its instance is running', () => {
      const key = newKey()

      beforeAll(async () =>
        sendInOrder(
          StartKeyedJob({ key, source: 'first' }),
          StartKeyedJob({ key, source: 'second' })
        )
      )

      it("should not run the handler again with ifRunning: 'ignore'", () => {
        expect(startsOf(key)).toEqual(['first'])
      })

      it('should start an instance of each workflow that the message starts by the same key', async () => {
        expect(await statesOf(KeyedJobState, key)).toHaveLength(1)
        expect(await statesOf(KeyedAuditState, key)).toHaveLength(1)
      })
    })

    describe('and its instance has completed', () => {
      const key = newKey()

      beforeAll(async () =>
        sendInOrder(
          StartKeyedJob({ key, source: 'first' }),
          FinishKeyedWork({ key }),
          StartKeyedJob({ key, source: 'late copy' })
        )
      )

      it('should not start it again', async () => {
        expect(startsOf(key)).toEqual(['first'])
        const states = await statesOf(KeyedJobState, key)
        expect(states.map(({ $status }) => $status)).toEqual([
          WorkflowStatus.Complete
        ])
      })
    })

    describe("and its instance has completed, with ifCompleted: 'startNew'", () => {
      const key = newKey()
      let firstId: string

      beforeAll(async () => {
        await sendInOrder(
          StartKeyedRound({ key, source: 'first' }),
          FinishKeyedWork({ key })
        )
        firstId = (await statesOf(KeyedRoundState, key))[0].$workflowId
        meet(key, 4)
        await sendAtOnce(
          ...Array.from({ length: 8 }, () =>
            StartKeyedRound({ key, source: 'second' })
          )
        )
      })

      it('should start one more, however many messages arrive at once', async () => {
        const states = await statesOf(KeyedRoundState, key)
        expect(
          states.filter(({ $status }) => $status === WorkflowStatus.Running)
        ).toHaveLength(1)
        expect(states).toHaveLength(2)
      })

      it('should keep the completed one as it was', async () => {
        const states = await statesOf(KeyedRoundState, key)
        expect(
          states.find(({ $workflowId }) => $workflowId === firstId)
        ).toMatchObject({
          key,
          source: 'first',
          $status: WorkflowStatus.Complete,
          $version: 2
        })
      })
    })

    describe('and its instance was saved before the workflow had a key', () => {
      const key = newKey()
      const $workflowId = randomUUID()

      beforeAll(async () => {
        await services[0].persistence.saveWorkflowState(
          Object.assign(new KeyedOrderState(), {
            $workflowId,
            $version: 0,
            $status: WorkflowStatus.Running,
            key,
            isPlaced: true
          })
        )
        await sendInOrder(PayKeyedOrder({ key }))
      })

      it('should continue that instance', async () => {
        const states = await statesOf(KeyedOrderState, key)
        expect(states).toHaveLength(1)
        expect(states[0]).toMatchObject({
          $workflowId,
          $status: WorkflowStatus.Complete
        })
      })
    })

    describe.each<{ difference: string; keys: TestKey[] }>([
      {
        difference: 'type',
        keys: (n => [n, String(n)])(Math.floor(Math.random() * 1e12))
      },
      {
        difference: 'case',
        keys: (key => [`${key}-a`, `${key}-A`])(newKey())
      },
      {
        difference: 'a trailing space',
        keys: (key => [key, `${key} `])(newKey())
      },
      {
        difference: 'the last of 512 characters',
        keys: (key => [key.padEnd(511, 'é') + 'a', key.padEnd(511, 'é') + 'b'])(
          newKey()
        )
      }
    ])('and two keys only differ in $difference', ({ keys }) => {
      beforeAll(async () =>
        sendInOrder(
          ...keys.map(key => StartKeyedJob({ key, source: 'first' })),
          ...keys.map(key => StartKeyedJob({ key, source: 'second' }))
        )
      )

      it('should start an instance for each', async () => {
        for (const key of keys) {
          const states = await statesOf(KeyedJobState, key)
          expect(states.map(state => [state.key, state.source])).toEqual([
            [key, 'first']
          ])
        }
      })
    })

    describe('and states are inserted directly', () => {
      const newState = (
        $status: WorkflowStatus = WorkflowStatus.Running
      ): KeyedJobState =>
        Object.assign(new KeyedJobState(), {
          $workflowId: randomUUID(),
          $version: 0,
          $status,
          key: newKey(),
          source: 'direct'
        })

      const optionsOf = (
        state: KeyedJobState,
        replaceCompleted = false
      ): InsertWorkflowStateOptions => ({
        key: createHash('sha256').update(String(state.key)).digest('hex'),
        replaceCompleted
      })

      /**
       * Creates a state with the key of another
       */
      const rivalOf = ({ key }: KeyedJobState): KeyedJobState =>
        Object.assign(newState(), { key })

      const isSaved = async ({
        key,
        $workflowId
      }: KeyedJobState): Promise<boolean> =>
        (await statesOf(KeyedJobState, key)).some(
          state => state.$workflowId === $workflowId
        )

      const insert = async (
        state: KeyedJobState,
        replaceCompleted = false,
        target: Persistence | PersistenceTransaction = services[0].persistence
      ): Promise<unknown> =>
        target.insertWorkflowState!(
          state,
          optionsOf(state, replaceCompleted)
        ).then(
          () => undefined,
          (error: unknown) => {
            errors.push(error)
            return error
          }
        )

      const begin = async (): Promise<PersistenceTransaction> =>
        services[0].persistence.beginTransaction!()

      const inTransaction = async (
        work: (transaction: PersistenceTransaction) => Promise<void>
      ): Promise<void> => {
        const transaction = await begin()
        await work(transaction)
        await transaction.commit()
      }

      describe('and one with the key runs', () => {
        const first = newState()
        const second = rivalOf(first)
        const refusals: unknown[] = []

        beforeAll(async () => {
          await insert(first)
          for (const replaceCompleted of [false, true]) {
            refusals.push(await insert(second, replaceCompleted))
          }
        })

        it('should refuse the second', async () => {
          for (const refusal of refusals) {
            expect(refusal).toBeInstanceOf(WorkflowKeyConflict)
            expect(refusal).toMatchObject({
              workflowStateName: KeyedJobState.NAME,
              workflowId: second.$workflowId
            })
          }
          expect(await isSaved(second)).toEqual(false)
        })
      })

      describe.each([
        {
          where: 'the persistence',
          run: async (work: (target: Persistence) => Promise<void>) =>
            work(services[0].persistence)
        },
        {
          where: 'a transaction',
          run: async (
            work: (target: PersistenceTransaction) => Promise<void>
          ) => inTransaction(work)
        }
      ])(
        'and one with the key is updated and completed with saveWorkflowState of $where',
        ({ run }) => {
          const first = newState()
          const refusals: unknown[] = []

          beforeAll(async () => {
            await run(async target => {
              await insert(first, false, target)
            })
            await run(async target =>
              target.saveWorkflowState({ ...first, $version: 1 })
            )
            refusals.push(await insert(rivalOf(first)))
            await run(async target =>
              target.saveWorkflowState({
                ...first,
                $version: 2,
                $status: WorkflowStatus.Complete
              })
            )
            refusals.push(await insert(rivalOf(first)))
          })

          it('should still have the key each time', () => {
            expect(
              refusals.map(refusal => refusal instanceof WorkflowKeyConflict)
            ).toEqual([true, true])
          })
        }
      )

      describe('and several are saved without a key', () => {
        const states = [newState(), newState(), newState()]
        const keyed = rivalOf(states[0])
        let refusal: unknown

        beforeAll(async () => {
          // As versions of a service without the key save them, on the persistence and in a transaction
          await services[0].persistence.saveWorkflowState(states[0])
          await services[0].persistence.saveWorkflowState(states[1])
          await inTransaction(async transaction =>
            transaction.saveWorkflowState(states[2])
          )
          refusal = await insert(keyed)
        })

        it('should save them all, since only keys are unique', async () => {
          expect(await Promise.all(states.map(isSaved))).toEqual([
            true,
            true,
            true
          ])
        })

        it('should not count them as having one', async () => {
          expect(refusal).toBeUndefined()
          expect(await isSaved(keyed)).toEqual(true)
        })
      })

      describe('and one with the key has completed', () => {
        const completed = newState(WorkflowStatus.Complete)
        const [refused, next, last] = [1, 2, 3].map(() => rivalOf(completed))
        let outcomes: unknown[]

        beforeAll(async () => {
          await insert(completed)
          outcomes = [
            await insert(refused),
            await insert(next, true),
            await insert(last, true)
          ]
        })

        it('should only replace it when asked to, and once', async () => {
          expect(outcomes).toEqual([
            expect.any(WorkflowKeyConflict),
            undefined,
            expect.any(WorkflowKeyConflict)
          ])
          expect(await isSaved(completed)).toEqual(true)
          expect(await isSaved(next)).toEqual(true)
        })
      })

      describe('and a transaction that replaces a completed one is rolled back', () => {
        const completed = newState(WorkflowStatus.Complete)
        const [rolledBack, refused, next] = [1, 2, 3].map(() =>
          rivalOf(completed)
        )
        let outcomes: unknown[]

        beforeAll(async () => {
          await insert(completed)
          const transaction = await begin()
          await insert(rolledBack, true, transaction)
          await transaction.rollback()
          outcomes = [await insert(refused), await insert(next, true)]
        })

        it('should keep nothing of it, so that the completed one has its key again', async () => {
          expect(await isSaved(rolledBack)).toEqual(false)
          expect(outcomes).toEqual([expect.any(WorkflowKeyConflict), undefined])
        })
      })

      describe('and two transactions that are open at once insert the same key', () => {
        const states = [newState()]
        states.push(rivalOf(states[0]))
        let outcomes: unknown[]

        beforeAll(async () => {
          const transactions = [await begin(), await begin()]
          const commit = async (index: number): Promise<unknown> =>
            transactions[index].commit().then(
              () => undefined,
              (error: unknown) => error
            )
          await insert(states[0], false, transactions[0])
          // It may be refused at once, wait for the first to end, or take the key if it's committed before the first
          const secondOutcome = insert(states[1], false, transactions[1]).then(
            async error => error ?? commit(1)
          )
          await sleep(100)
          outcomes = [await commit(0), await secondOutcome]
          await Promise.all(
            transactions.map(async t => t.rollback().catch(() => undefined))
          )
          errors.push(...outcomes.filter(error => error !== undefined))
        })

        it('should let one of them have it', async () => {
          const refusals = outcomes.filter(error => error !== undefined)
          expect(refusals).toEqual([expect.any(WorkflowKeyConflict)])
          expect(await Promise.all(states.map(isSaved))).toEqual(
            outcomes.map(error => error === undefined)
          )
        })
      })

      describe.each([
        { what: 'is new', replaceCompleted: false },
        { what: "is a completed one's", replaceCompleted: true }
      ])(
        'and a transaction holds a key that $what for long',
        ({ replaceCompleted }) => {
          const first = newState()
          const inserted: { ms: number; error: unknown }[] = []
          let afterwards: unknown

          beforeAll(async () => {
            if (replaceCompleted) {
              await insert(
                Object.assign(rivalOf(first), {
                  $status: WorkflowStatus.Complete
                })
              )
            }
            const holder = await begin()
            await insert(first, replaceCompleted, holder)
            const waiting = await begin()
            for (const target of [waiting, services[1].persistence]) {
              const startedAt = Date.now()
              const outcome = insert(
                rivalOf(first),
                replaceCompleted,
                target
              ).then(error => ({ ms: Date.now() - startedAt, error }))
              inserted.push(
                await Promise.race([
                  outcome,
                  sleep(HELD_KEY_LIMIT_MS).then(() => ({
                    ms: Infinity,
                    error: undefined
                  }))
                ])
              )
            }
            // One that only checks when it's committed is refused by now, or once the first is
            await holder.commit().catch((error: unknown) => errors.push(error))
            await waiting.rollback()
            afterwards = await insert(rivalOf(first), replaceCompleted)
          })

          it('should not wait for long, nor say that the key is taken for good', () => {
            for (const { ms, error } of inserted) {
              expect(ms).toBeLessThan(HELD_KEY_LIMIT_MS)
              if (error !== undefined) {
                expect(error).toBeInstanceOf(WorkflowKeyHeld)
              }
            }
          })

          it('should keep the key unique once it has ended', () => {
            expect(afterwards).toBeInstanceOf(WorkflowKeyConflict)
            expect(afterwards).not.toBeInstanceOf(WorkflowKeyHeld)
          })
        }
      )

      describe('and transactions that are open at once insert different keys', () => {
        const states = [newState(), newState(), newState()]
        let refusals: unknown[]

        beforeAll(async () => {
          const transactions = await Promise.all(states.map(begin))
          // A database that locks the gap a key would be in deadlocks if completed states are looked for before inserting
          refusals = await Promise.all(
            states.map(async (state, index) =>
              insert(state, true, transactions[index])
            )
          )
          await Promise.all(transactions.map(async t => t.commit()))
        })

        it('should save them all', async () => {
          expect(refusals).toEqual([undefined, undefined, undefined])
          expect(await Promise.all(states.map(isSaved))).toEqual([
            true,
            true,
            true
          ])
        })
      })
    })

    // Last, once everything above has been logged
    describe('and everything is logged', () => {
      it('should dead-letter nothing', () => {
        expect(services.map(({ queue }) => queue.deadLetterQueueDepth)).toEqual(
          [0, 0]
        )
      })

      it('should log no key, nor its hash', () => {
        expect(logger.logs.length).toBeGreaterThan(0)
        expect(logger.holding(KEY_PREFIX)).toEqual([])
        expect(logger.logs.filter(log => HASH.test(log))).toEqual([])
      })

      it('should have neither in the errors of the persistence', () => {
        const written = inspect(errors, { depth: null, showHidden: true })
        expect(errors.length).toBeGreaterThan(0)
        expect(written).not.toContain(KEY_PREFIX)
        expect(written).not.toMatch(HASH)
      })
    })
  })

  if (holdIndexBuild) {
    describe('when the index that keeps keys unique is still being built', () => {
      const store = 'keys_building'
      const workflow = {
        workflowStateType: KeyedJobState,
        lookupFields: ['key']
      }
      const keyed = [{ ...workflow, hasKey: true }]
      let persistence: Persistence
      let errorWhileBuilding: unknown
      let isProvisionedEarly: boolean
      let errorAfter: unknown

      const initialize = async (): Promise<unknown> =>
        persistence.initialize!({
          workflows: keyed,
          verifyResources: true
        }).then(
          () => undefined,
          (error: unknown) => error
        )

      beforeAll(async () => {
        persistence = createPersistence(store)
        persistence.prepare!({
          loggerFactory: new RecordingLogger().factory
        })
        await persistence.provision!({ workflows: [workflow], dryRun: false })
        const finishBuild = await holdIndexBuild(
          store,
          await persistence.provision!({ workflows: keyed, dryRun: true })
        )
        errorWhileBuilding = await initialize()
        let isProvisioned = false
        const provisioning = persistence.provision!({
          workflows: keyed,
          dryRun: false
        }).then(
          () => {
            isProvisioned = true
          },
          () => undefined
        )
        await sleep(200)
        isProvisionedEarly = isProvisioned
        await finishBuild()
        await provisioning
        await persistence.provision!({ workflows: keyed, dryRun: false })
        errorAfter = await initialize()
      })

      afterAll(async () =>
        persistence.dispose?.({ signal: new AbortController().signal })
      )

      it('should fail at startup, and say to wait for it', () => {
        expect(errorWhileBuilding).toBeInstanceOf(ResourcesNotProvisioned)
        expect((errorWhileBuilding as Error).message).toMatch(
          /still being built.*wait/i
        )
      })

      it('should not say that it is provisioned either', () => {
        expect(isProvisionedEarly).toEqual(false)
      })

      it('should start once it is done', () => {
        expect(errorAfter).toBeUndefined()
      })
    })
  }
}
