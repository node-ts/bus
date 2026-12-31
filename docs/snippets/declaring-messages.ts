import { handlerFor } from '@node-ts/bus-core'
import {
  Command,
  defineCommand,
  defineEvent,
  MessageOf
} from '@node-ts/bus-messages'

// #region define
export const RefundPayment = defineCommand('my-app/accounts/refund-payment')<{
  paymentId: string
  amount: number
}>()
// The type of the message, for where you need to name it
export type RefundPayment = MessageOf<typeof RefundPayment>

// The contract version defaults to 0
export const PaymentRefunded = defineEvent('my-app/accounts/payment-refunded', {
  version: 1
})<{ paymentId: string }>()
// #endregion define

// #region use
export const refundPaymentHandler = handlerFor(
  RefundPayment,
  async ({ paymentId }, _attributes, ctx) => {
    await ctx.publish(PaymentRefunded({ paymentId }))
  }
)
// #endregion use

// #region class
export class TransferMoney extends Command {
  static readonly NAME = 'my-app/accounts/transfer-money'
  readonly $name = TransferMoney.NAME
  $version = 0

  readonly fromAccountId: string
  readonly toAccountId: string
  readonly amount: number

  constructor(fields: {
    fromAccountId: string
    toAccountId: string
    amount: number
  }) {
    super()
    this.fromAccountId = fields.fromAccountId
    this.toAccountId = fields.toAccountId
    this.amount = fields.amount
  }

  needsApproval(): boolean {
    return this.amount > 10_000
  }
}

const transferMoney = new TransferMoney({
  fromAccountId: 'savings',
  toAccountId: 'current',
  amount: 500
})
// #endregion class

console.log(transferMoney.needsApproval())
