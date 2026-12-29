import { Bus } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import { BusSqsLambdaReceiver } from '@node-ts/bus-sqs-lambda'
import type { SQSEvent } from 'aws-lambda'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { RoomReserved } from './messages/reserve-room.js'

const bus = Bus.configure()
  .withTransport(
    new SqsTransport({
      awsRegion: process.env.AWS_REGION,
      awsAccountId: process.env.AWS_ACCOUNT_ID,
      queueName: 'reservations-service',
      deadLetterQueueName: 'reservations-service-dead-letter'
    })
  )
  .withHandler(reserveRoomHandler)
  .withSentMessages(RoomReserved)
  .withReceiver(new BusSqsLambdaReceiver())
  .withInterruptSignals([])
  .build()

// #region handler
// Still starts when the module loads, once per Lambda instance
const initialized = bus.initialize()

export const handler = async (event: SQSEvent) => {
  await initialized
  return bus.receive(event)
}
// #endregion handler
