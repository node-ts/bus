import { Bus } from '@node-ts/bus-core'
import {
  emailReceiptHandler,
  shipItemHandler
} from './handlers/fulfilment-handlers.js'
import { messageTypes } from './message-types.generated.js'
import { ItemPurchased } from './messages/index.js'
import { fulfilmentWorkflow } from './workflows/fulfilment-workflow.js'

const bus = Bus.configure()
  // Includes the workflow state, so its Dates are restored when it's read
  .withMessageTypes(messageTypes)
  .withWorkflow(fulfilmentWorkflow)
  // In a real system these would usually run in other services
  .withHandler(shipItemHandler, emailReceiptHandler)
  .build()

await bus.initialize()
await bus.start()

await bus.publish(ItemPurchased({ itemId: 'item-1', customerId: 'customer-1' }))
