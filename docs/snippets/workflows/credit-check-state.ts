import { WorkflowState } from '@node-ts/bus-core'

// #region state
export class CreditCheckState extends WorkflowState {
  static readonly NAME = 'my-app/credit/credit-check-state'
  readonly $name = CreditCheckState.NAME

  orderId!: string
  approved!: boolean
}
// #endregion state
