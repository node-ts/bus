import { Bus } from '@node-ts/bus-core'
import { creditCardChargedHandler } from './handlers/credit-card-charged-handler.js'
import { messageTypes } from './message-types.generated.js'

const bus = Bus.configure()
  // Restores the Dates, Maps, Sets, bigints and classes in received messages
  .withMessageTypes(messageTypes)
  .withHandler(creditCardChargedHandler)
  .build()

await bus.initialize()
await bus.start()
