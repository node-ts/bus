import { Bus, handlerFor } from '@node-ts/bus-core'
import { messageTypes } from './message-types.generated.js'
import { ChargeCreditCard, CreditCardCharged } from './messages/index.js'

// #region read
const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withHandler(
    handlerFor(
      ChargeCreditCard,
      async ({ creditCardToken, amount }, attributes, ctx) => {
        console.log('Charging card', {
          messageId: attributes.messageId,
          sentAt: attributes.sentAt
        })
        // CreditCardCharged gets a messageId and sentAt of its own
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
// #endregion read

await bus.initialize()
await bus.start()

// #region send
const idempotencyKey = 'c0a8e0d2-4f1b-4f7e-9d3a-6b2e8f1c5a90'
const command = ChargeCreditCard({ creditCardToken: 'tok_visa', amount: 1200 })
// One id per message, so other messages sent for the same request get ids of their own
await bus.send(command, {
  messageId: `${idempotencyKey}:${command.$name}`
})
// #endregion send
