import { defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'

/**
 * The key of a message that starts a workflow in the workflow key tests
 */
export type TestKey = string | number

/**
 * Starts or continues an order, whichever of the two arrives first
 */
export const PlaceKeyedOrder = defineCommand(
  '@node-ts/bus-test/place-keyed-order'
)<{ key: TestKey }>()
export const PayKeyedOrder = defineCommand(
  '@node-ts/bus-test/pay-keyed-order'
)<{
  key: TestKey
}>()

/**
 * Starts a job and its audit, two workflows with the same key, unless they've started before
 */
export const StartKeyedJob = defineCommand(
  '@node-ts/bus-test/start-keyed-job'
)<{
  key: TestKey
  source: string
}>()

/**
 * Starts a round, unless one is running
 */
export const StartKeyedRound = defineCommand(
  '@node-ts/bus-test/start-keyed-round'
)<{ key: TestKey; source: string }>()

/**
 * Completes the job and the round that have the key
 */
export const FinishKeyedWork = defineCommand(
  '@node-ts/bus-test/finish-keyed-work'
)<{ key: TestKey }>()

export class KeyedOrderState extends WorkflowState {
  static NAME = '@node-ts/bus-test/keyed-order-state'
  $name = KeyedOrderState.NAME

  key: TestKey
  isPlaced?: boolean
  isPaid?: boolean
}

export class KeyedJobState extends WorkflowState {
  static NAME = '@node-ts/bus-test/keyed-job-state'
  $name = KeyedJobState.NAME

  key: TestKey
  source: string
}

export class KeyedAuditState extends WorkflowState {
  static NAME = '@node-ts/bus-test/keyed-audit-state'
  $name = KeyedAuditState.NAME

  key: TestKey
}

export class KeyedRoundState extends WorkflowState {
  static NAME = '@node-ts/bus-test/keyed-round-state'
  $name = KeyedRoundState.NAME

  key: TestKey
  source: string
}

/**
 * The `source` of a job that's discarded as it starts
 */
export const DISCARDED = 'discarded'

const byKey = {
  lookup: ({ key }: { key: TestKey }) => key,
  mapsTo: 'key'
} as const

/**
 * Creates the workflows that the workflow key tests run
 * @param onStart called by each handler that starts or continues an instance, before what it returns is saved
 */
export const createKeyedWorkflows = (
  onStart: (key: TestKey, source: string) => Promise<void>
) => [
  defineWorkflow(KeyedOrderState)
    .startedBy(
      PlaceKeyedOrder,
      { ...byKey, ifRunning: 'continue' },
      async ({ key }, { isPaid }, ctx) => {
        await onStart(key, 'place')
        return isPaid ? ctx.complete({ isPlaced: true }) : { isPlaced: true }
      }
    )
    .startedBy(
      PayKeyedOrder,
      { ...byKey, ifRunning: 'continue' },
      async ({ key }, { isPlaced }, ctx) => {
        await onStart(key, 'pay')
        return isPlaced ? ctx.complete({ isPaid: true }) : { isPaid: true }
      }
    ),
  defineWorkflow(KeyedJobState)
    .startedBy(
      StartKeyedJob,
      { ...byKey, ifRunning: 'ignore' },
      async ({ key, source }, _state, ctx) => {
        await onStart(key, source)
        return source === DISCARDED ? ctx.discard() : { source }
      }
    )
    .when(FinishKeyedWork, byKey, (_message, _state, ctx) => ctx.complete()),
  defineWorkflow(KeyedAuditState).startedBy(
    StartKeyedJob,
    { ...byKey, ifRunning: 'ignore' },
    () => ({})
  ),
  defineWorkflow(KeyedRoundState)
    .startedBy(
      StartKeyedRound,
      { ...byKey, ifRunning: 'ignore', ifCompleted: 'startNew' },
      async ({ key, source }) => {
        await onStart(key, source)
        return { source }
      }
    )
    .when(FinishKeyedWork, byKey, (_message, _state, ctx) => ctx.complete())
]
