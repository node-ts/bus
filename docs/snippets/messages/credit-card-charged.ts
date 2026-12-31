import { defineEvent, MessageOf } from '@node-ts/bus-messages'

/** A credit card was charged */
export const CreditCardCharged = defineEvent(
  'my-app/accounts/credit-card-charged'
)<{
  /** Identifies the card that was charged */
  creditCardToken: string
  /** What it was charged, in USD */
  amount: number
  chargedAt: Date
}>()
export type CreditCardCharged = MessageOf<typeof CreditCardCharged>
