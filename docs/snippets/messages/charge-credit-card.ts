import { defineCommand, MessageOf } from '@node-ts/bus-messages'

/** Charges a credit card */
export const ChargeCreditCard = defineCommand(
  'my-app/accounts/charge-credit-card'
)<{
  /** Identifies the card to charge */
  creditCardToken: string
  /** What to charge it, in USD */
  amount: number
}>()
export type ChargeCreditCard = MessageOf<typeof ChargeCreditCard>
