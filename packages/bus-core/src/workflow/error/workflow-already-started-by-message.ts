import { Message, MessageDeclaration } from '@node-ts/bus-messages'

/**
 * Thrown when a workflow is given two `startedBy` handlers for the same message
 */
export class WorkflowAlreadyStartedByMessage extends Error {
  constructor(
    readonly workflowName: string,
    readonly messageType: MessageDeclaration<Message>
  ) {
    super(`Attempted to re-register the same message as starting a workflow`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
