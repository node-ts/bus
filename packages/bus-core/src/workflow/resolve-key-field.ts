import { Message, MessageDeclaration } from '@node-ts/bus-messages'
import { getMessageName } from '../handler/get-message-name'
import { WorkflowKeyMisconfigured } from './error'
import { WorkflowStartMapping } from './message-workflow-mapping'

const IF_RUNNING_OPTIONS: unknown[] = ['ignore', 'continue']
const IF_COMPLETED_OPTIONS: unknown[] = [undefined, 'ignore', 'startNew']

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
  return undefined
}

/**
 * Checks the mappings that a workflow's `startedBy` handlers were given, and gets the field that holds its key. The
 * workflow registry and `testWorkflow()` share it.
 * @param workflowName the name of the workflow, for the error
 * @param startedBy the messages that start the workflow, each with its mapping, if it has one
 * @param when the messages the workflow handles with `when`
 * @returns the field, or `undefined` if the workflow has no key
 * @throws WorkflowKeyMisconfigured if a mapping lacks something, or they can't be used together
 */
export const resolveKeyField = (
  workflowName: string,
  startedBy: Iterable<
    readonly [MessageDeclaration<Message>, WorkflowStartMapping | undefined]
  >,
  when: Iterable<MessageDeclaration<Message>>
): string | undefined => {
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
  const misconfigured = (problem: string) =>
    new WorkflowKeyMisconfigured(workflowName, problem)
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
  const whenNames = new Set(Array.from(when, getMessageName))
  const inBoth = starts.find(({ messageName }) => whenNames.has(messageName))
  if (inBoth) {
    throw misconfigured(
      `${inBoth.messageName} is in both startedBy() and when(), so both handlers would run for the same instance`
    )
  }
  return mapsTo
}
