import { handlerFor } from '@node-ts/bus-core'
import { CreditCardCharged } from '../messages/credit-card-charged.js'

export const creditCardChargedHandler = handlerFor(
  CreditCardCharged,
  ({ chargedAt }) =>
    // A Date, as it was sent
    console.log(chargedAt.toISOString())
)
