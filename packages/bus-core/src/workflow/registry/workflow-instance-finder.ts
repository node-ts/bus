import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { Logger } from '../../logger'
import { WorkflowStateStore } from '../../outbox/unit-of-work-context'
import { Serializer } from '../../serialization'
import { ClassConstructor } from '../../util'
import { WorkflowInstanceNotFound, WorkflowKeyInvalid } from '../error'
import {
  MessageWorkflowMapping,
  WorkflowStartMapping
} from '../message-workflow-mapping'
import { InsertWorkflowStateOptions, WorkflowStateQuery } from '../persistence'
import { resolveKeyedStart } from '../resolve-keyed-start'
import { toPersistedLookupValue } from '../to-persisted-lookup-value'
import { createWorkflowKey, resolveWorkflowKeyValue } from '../workflow-key'
import { WorkflowState, WorkflowStatus } from '../workflow-state'

/**
 * The most ids of workflow instances logged for a message that matches them
 */
const MAX_LOGGED_WORKFLOW_IDS = 5

/**
 * The workflow that instances are looked for
 */
export interface FindableWorkflow {
  workflowName: string
  workflowStateType: ClassConstructor<WorkflowState>
  workflowStateName: string
  /**
   * The field of its state that holds its key, if it has one
   */
  keyField: string | undefined
}

/**
 * What to do with a message that starts a workflow by a key. To start an instance, its state gets `initialState` and is
 * inserted with `insert`.
 */
export type KeyedStartResult =
  | { action: 'ignore' }
  | { action: 'continue'; instances: WorkflowState[] }
  | {
      action: 'start'
      initialState: object
      insert: InsertWorkflowStateOptions
    }

/**
 * Names the type of a lookup value for a log, without the value, such as `Array` or `Object`
 */
const describeType = (value: unknown): string =>
  typeof value === 'object'
    ? (value?.constructor?.name ?? 'object')
    : typeof value

/**
 * Describes the workflow instances a message is ignored for, for a log
 */
const describeInstances = (workflowState: WorkflowState[]) => ({
  instances: workflowState.length,
  workflowIds: workflowState
    .slice(0, MAX_LOGGED_WORKFLOW_IDS)
    .map(state => state.$workflowId)
})

/**
 * Finds the instances of a workflow that a message is for with a mapping, and logs why a message is ignored
 */
export class WorkflowInstanceFinder {
  /**
   * @param logger the workflow registry's logger
   * @param serializer the serializer of the bus, which writes its workflow state
   * @param store gets where the message being handled reads workflow state: its transaction or the persistence
   */
  constructor(
    private readonly logger: Logger,
    private readonly serializer: Serializer,
    private readonly store: () => Pick<WorkflowStateStore, 'getWorkflowState'>
  ) {}

  /**
   * Finds what a message that starts a workflow by a key does: it continues the running instances that have it, is
   * ignored, or starts an instance under the key. Instances are looked for by the field rather than by the key, so those
   * saved before the workflow had a key are found too. If another message inserts the key meanwhile, saving throws
   * `WorkflowKeyConflict`, and the retry finds that instance.
   * @param failMessage has the message dead-lettered
   * @throws WorkflowKeyInvalid if the message has no key that can be stored, and it's failed
   */
  async findToStart(
    message: Message,
    attributes: MessageAttributes,
    { workflowName, workflowStateType, workflowStateName }: FindableWorkflow,
    mapping: WorkflowStartMapping,
    failMessage: () => Promise<void>
  ): Promise<KeyedStartResult> {
    const { mapsTo } = mapping
    const logContext = {
      messageName: message.$name,
      messageId: attributes.messageId,
      workflowName,
      mapsTo
    }
    const lookupResult: unknown = mapping.lookup(message, attributes)
    const { value, problem } = resolveWorkflowKeyValue(
      lookupResult,
      this.serializer
    )
    if (problem !== undefined) {
      // Ignoring it could lose an order, and a retry can't change what's in the message
      await failMessage()
      throw new WorkflowKeyInvalid(workflowName, message.$name, mapsTo, problem)
    }

    const startsNewIfCompleted = mapping.ifCompleted === 'startNew'
    const start = resolveKeyedStart(
      await this.store().getWorkflowState({
        workflowStateType,
        field: mapsTo as WorkflowStateQuery['field'],
        value,
        includeCompleted: !startsNewIfCompleted
      }),
      mapping
    )
    switch (start.action) {
      case 'continue':
        return { action: 'continue', instances: start.instances }
      case 'ignoreRunning':
        this.logger.debug(
          'Workflow instance for message is already running. Ignoring.',
          { ...logContext, ...describeInstances(start.instances) }
        )
        return { action: 'ignore' }
      case 'ignoreCompleted':
        this.logger.info(
          'Workflow instance for message has already completed, so it is not started again. Ignoring.',
          {
            ...logContext,
            ...describeInstances(start.instances),
            help:
              "A completed instance keeps its key until it's deleted, so that a late copy of the message can't repeat its" +
              ` work. To start another for the same ${mapsTo}, add ifCompleted: 'startNew' to the mapping of` +
              ` startedBy(${message.$name}).`
          }
        )
        return { action: 'ignore' }
      case 'start':
        return {
          action: 'start',
          // What the lookup returned, rather than the value that's stored, so a Date is still one
          initialState: { [mapsTo]: lookupResult },
          insert: {
            key: createWorkflowKey(workflowStateName, mapsTo, value),
            replaceCompleted: startsNewIfCompleted
          }
        }
    }
  }

  /**
   * Finds the running instances that a message a workflow handles with `when` is for. Without any, it logs why the message
   * is ignored.
   *
   * A message for an instance that has completed, such as a timeout that arrives after the step it guards, is expected, so
   * it's logged at debug. One that matches no instance at all may be misrouted or mapped wrongly, so it's logged as a
   * warning. So is one whose lookup value has the wrong type. It isn't failed: retrying can't change what's in the message,
   * and an error would also fail the message's other handlers. With `ifNotFound: 'retry'`, one that matches no completed
   * instance is.
   * @returns the instances, or none if the message is ignored
   * @throws WorkflowInstanceNotFound if the mapping says to retry the message
   */
  async findToHandle(
    message: Message,
    attributes: MessageAttributes,
    { workflowName, workflowStateType, keyField }: FindableWorkflow,
    { lookup, mapsTo, ifNotFound }: MessageWorkflowMapping
  ): Promise<WorkflowState[]> {
    const lookupResult: unknown = lookup(message, attributes)
    const lookupValue = toPersistedLookupValue(lookupResult, this.serializer)
    const logContext = {
      messageName: message.$name,
      messageId: attributes.messageId,
      workflowName,
      mapsTo
    }

    if (lookupValue === undefined) {
      if (
        [undefined, null, ''].includes(
          lookupResult as string | null | undefined
        )
      ) {
        this.warnNotFound(logContext)
      } else {
        this.logger.warn(
          "A workflow message's lookup value has a type that no workflow instance is found by. Ignoring.",
          {
            ...logContext,
            lookupValueType: describeType(lookupResult),
            help:
              `The lookup of ${workflowName} returned a value of type ${describeType(lookupResult)} to match against` +
              ` ${mapsTo}. It must return a string, finite number, bigint, boolean or Date that the serializer writes as` +
              ` a string, number or boolean.`
          }
        )
      }
      return []
    }

    const query = { workflowStateType, field: mapsTo, value: lookupValue }
    const running = await this.store().getWorkflowState({
      ...query,
      includeCompleted: false
    })
    if (running.length) {
      return running
    }

    // Only read on a miss, so a message for a running instance costs no extra query. It's in the message's transaction too,
    // so a miss doesn't wait for a second connection while the transaction holds one.
    const found = await this.store().getWorkflowState({
      ...query,
      includeCompleted: true
    })
    // An instance that started since the first query is running, not completed, so it doesn't count
    const completed = found.filter(
      state => state.$status === WorkflowStatus.Complete
    )
    if (
      ifNotFound === 'retry' &&
      // One that started since the first query hasn't been given the message, so that's retried too
      (!completed.length || completed.length < found.length) &&
      // No instance ever has a key that can't be stored
      (mapsTo !== keyField ||
        resolveWorkflowKeyValue(lookupResult, this.serializer).problem ===
          undefined)
    ) {
      throw new WorkflowInstanceNotFound(workflowName, message.$name, mapsTo)
    }

    if (completed.length) {
      const { instances, workflowIds } = describeInstances(completed)
      this.logger.debug(
        'Workflow instance for message has already completed. Ignoring.',
        { ...logContext, completedInstances: instances, workflowIds }
      )
    } else {
      this.warnNotFound(logContext, describeType(lookupResult))
    }
    return []
  }

  /**
   * @param lookupValueType the type of what the lookup returned, if that's a value to look for
   */
  private warnNotFound(
    logContext: { workflowName: string; mapsTo: string },
    lookupValueType?: string
  ): void {
    this.logger.warn('No workflow instance found for message. Ignoring.', {
      ...logContext,
      lookupValueType,
      help:
        `Check that the message was meant for ${logContext.workflowName}, and that its lookup returns the ${logContext.mapsTo}` +
        ` of an instance` +
        (lookupValueType
          ? `, with the type it has in the state: it returned a value of type ${lookupValueType}`
          : '') +
        `. With the default mapping, only messages sent from the workflow, or from handlers of the` +
        ` messages it sent, carry its workflowId.`
    })
  }
}
