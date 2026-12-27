import { handlerFor } from '@node-ts/bus-core'
import { CreditCardCharged } from '../messages/credit-card-charged.js'

export const creditCardChargedHandler = handlerFor(CreditCardCharged, event =>
  // A Date, as it was sent
  console.log(event.chargedAt.toISOString())
)
