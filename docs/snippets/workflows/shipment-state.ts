import { WorkflowState } from '@node-ts/bus-core'

export class ShipmentState extends WorkflowState {
  static readonly NAME = 'my-app/orders/shipment-state'
  readonly $name = ShipmentState.NAME

  orderId!: string
  // Missing until the message that sets it has arrived
  amount?: number
  isPaid?: boolean
}
