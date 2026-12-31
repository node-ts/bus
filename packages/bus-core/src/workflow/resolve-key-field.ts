import { Message, MessageDeclaration } from '@node-ts/bus-messages'
import { getMessageName } from '../handler/get-message-name'
import { WorkflowKeyMisconfigured } from './error'
import {
  MessageWorkflowMapping,
  WorkflowStartMapping
} from './message-workflow-mapping'

const IF_RUNNING_OPTIONS: unknown[] = ['ignore', 'continue']
const IF_COMPLETED_OPTIONS: unknown[] = [undefined, 'ignore', 'startNew']
const IF_NOT_FOUND_OPTIONS: unknown[] = [undefined, 'ignore', 'retry']

/**
 * Every option of a `startedBy` mapping. The type has the compiler check that none is missing.
 */
const START_OPTIONS: Record<keyof WorkflowStartMapping, true> = {
  lookup: true,
  mapsTo: true,
  ifRunning: true,
  ifCompleted: true
}

/**
 * What's wrong with one mapping, which the compiler finds too, but JavaScript has no compiler
 */
const findProblem = (mapping: unknown): string | undefined => {
  if (typeof mapping !== 'object' || mapping === null) {
    return "has a mapping that isn't an object"
  }
  const { lookup, mapsTo, ifRunning, ifCompleted } =
    mapping as Partial<WorkflowStartMapping>
  if (typeof lookup !== 'function') {
    return "has a mapping whose lookup isn't a function"
  }
  if (typeof mapsTo !== 'string' || !mapsTo) {
    return "has a mapping whose mapsTo isn't the name of a field"
  }
  if ((mapsTo as string).startsWith('$')) {
    return `has a mapping whose mapsTo is ${String(mapsTo)}, a field that the bus sets`
  }
  if (!IF_RUNNING_OPTIONS.includes(ifRunning)) {
    return "has a mapping without ifRunning, which has to be 'ignore' or 'continue'"
  }
  if (!IF_COMPLETED_OPTIONS.includes(ifCompleted)) {
    return "has a mapping whose ifCompleted isn't 'ignore' or 'startNew'"
  }
  const unknownOption = Object.keys(mapping).find(
    option => !Object.hasOwn(START_OPTIONS, option)
  )
  if (unknownOption !== undefined) {
    return `has a mapping with ${unknownOption}, which isn't one of its options: ${Object.keys(START_OPTIONS).join(', ')}`
  }
  return undefined
}

/**
 * Whether a `when` mapping's `ifNotFound` is something the bus doesn't know, and would ignore. Other mistakes in one have
 * errors of their own.
 */
const hasUnknownIfNotFound = (mapping: MessageWorkflowMapping | undefined) =>
  !IF_NOT_FOUND_OPTIONS.includes(mapping?.ifNotFound)

/**
 * Checks the mappings that a workflow's `startedBy` handlers were given, and gets the field that holds its key. The
 * workflow registry and `testWorkflow()` share it.
 * @param workflowName the name of the workflow, for the error
 * @param startedBy the messages that start the workflow, each with its mapping, if it has one
 * @param when the messages the workflow handles with `when`, each with its mapping, if it has one
 * @returns the field, or `undefined` if the workflow has no key
 * @throws WorkflowKeyMisconfigured if a mapping lacks something, or they can't be used together
 */
export const resolveKeyField = (
  workflowName: string,
  startedBy: Iterable<
    readonly [MessageDeclaration<Message>, WorkflowStartMapping | undefined]
  >,
  when: Iterable<
    readonly [MessageDeclaration<Message>, MessageWorkflowMapping | undefined]
  >
): string | undefined => {
  const misconfigured = (problem: string) =>
    new WorkflowKeyMisconfigured(workflowName, problem)
  const whenHandlers = Array.from(when)
  const unknown = whenHandlers.find(([, mapping]) =>
    hasUnknownIfNotFound(mapping)
  )
  if (unknown) {
    throw misconfigured(
      `when(${getMessageName(unknown[0])}) has a mapping whose ifNotFound isn't 'ignore' or 'retry'`
    )
  }
  const handlers = Array.from(startedBy)
  if (handlers.every(([, mapping]) => mapping === undefined)) {
    return undefined
  }
  const starts = handlers.map(([message, mapping]) => ({
    messageName: getMessageName(message),
    mapping
  }))
  const [first, ...others] = starts.flatMap(({ messageName, mapping }) =>
    mapping === undefined ? [] : [{ messageName, mapping }]
  )
  for (const { messageName, mapping } of [first, ...others]) {
    const problem = findProblem(mapping)
    if (problem) {
      throw misconfigured(`startedBy(${messageName}) ${problem}`)
    }
  }
  const unkeyed = starts.find(({ mapping }) => mapping === undefined)
  if (unkeyed) {
    throw misconfigured(
      `startedBy(${first.messageName}) has a mapping, but startedBy(${unkeyed.messageName}) doesn't, so it would start an instance without a key`
    )
  }
  const { mapsTo, ifRunning } = first.mapping
  for (const { messageName, mapping } of others) {
    if (mapping.mapsTo !== mapsTo) {
      throw misconfigured(
        `startedBy(${first.messageName}) maps to ${String(mapsTo)}, but startedBy(${messageName}) maps to ${String(mapping.mapsTo)}`
      )
    }
    if (mapping.ifRunning !== ifRunning) {
      throw misconfigured(
        `startedBy(${first.messageName}) has ifRunning: '${ifRunning}', but startedBy(${messageName}) has '${mapping.ifRunning}'`
      )
    }
  }
  const whenNames = new Set(
    whenHandlers.map(([message]) => getMessageName(message))
  )
  const inBoth = starts.find(({ messageName }) => whenNames.has(messageName))
  if (inBoth) {
    throw misconfigured(
      `${inBoth.messageName} is in both startedBy() and when(), so both handlers would run for the same instance`
    )
  }
  return mapsTo
}
