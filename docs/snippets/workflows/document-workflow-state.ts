import { WorkflowState } from '@node-ts/bus-core'

export class DocumentWorkflowState extends WorkflowState {
  static readonly NAME = 'my-app/documents/document-workflow-state'
  readonly $name = DocumentWorkflowState.NAME

  key!: string
}
