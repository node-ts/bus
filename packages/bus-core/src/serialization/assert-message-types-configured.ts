import { MessageTypes } from '@node-ts/bus-messages'
import { HandlerRegistry } from '../handler'
import { WorkflowRegistry } from '../workflow/registry/workflow-registry'
import { MessageTypesMissing } from './error'

/**
 * Checks every handled message and workflow state has an entry in the bus' message types, so a generated file
 * that's out of date or wasn't passed to `withMessageTypes()` is caught at startup. Only a bus on which
 * `withMessageTypes()` was called is checked, since the compiler checks what others register. Send-only buses and buses
 * with no handlers or workflows only serialize, which doesn't need message types, so they aren't checked either. Nor are
 * messages with a schema, which restores them.
 * @throws MessageTypesMissing if any of them has no entry
 */
export const assertMessageTypesConfigured = (
  messageTypes: MessageTypes,
  handlerRegistry: HandlerRegistry,
  workflowRegistry: WorkflowRegistry
): void => {
  const missingNames = [
    ...handlerRegistry
      .getMessageNames()
      .filter(name => !handlerRegistry.getMessageSchema(name)),
    ...workflowRegistry.getWorkflowStateNames()
  ].filter(name => !Object.hasOwn(messageTypes.messages, name))
  if (missingNames.length) {
    throw new MessageTypesMissing(missingNames)
  }
}
