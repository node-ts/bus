import { Bus, handlerFor } from '@node-ts/bus-core'
import { messageTypes } from './message-types.generated.js'
import { ChargeCreditCard, CreditCardCharged } from './messages/index.js'

const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withHandler(
    handlerFor(
      ChargeCreditCard,
      async ({ creditCardToken, amount }, attributes, ctx) => {
        console.log('Charging card', {
          correlationId: attributes.correlationId
        })
        // CreditCardCharged gets the command's correlation id
        await ctx.publish(
          CreditCardCharged({
            creditCardToken,
            amount,
            chargedAt: new Date()
          })
        )
      }
    )
  )
  .build()

await bus.initialize()
await bus.start()

await bus.send(
  ChargeCreditCard({ creditCardToken: 'tok_visa', amount: 1200 }),
  { correlationId: 'cd091b26-f0e6-43fb-9962-c06786948e26' }
)
