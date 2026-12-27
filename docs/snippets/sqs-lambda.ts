import { Bus } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import { BusSqsLambdaReceiver } from '@node-ts/bus-sqs-lambda'
import type { SQSHandler } from 'aws-lambda'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { RoomReserved } from './messages/reserve-room.js'

const sqsTransport = new SqsTransport({
  awsRegion: process.env.AWS_REGION,
  awsAccountId: process.env.AWS_ACCOUNT_ID,
  queueName: 'reservations-service',
  deadLetterQueueName: 'reservations-service-dead-letter'
})

const bus = Bus.configure()
  .withTransport(sqsTransport)
  .withHandler(reserveRoomHandler)
  // The handler publishes it, so it needs a topic
  .withSentMessages(RoomReserved)
  // Lambda reads the queue and passes each batch to the bus
  .withReceiver(new BusSqsLambdaReceiver())
  // Lambda owns the process, so don't listen for shutdown signals
  .withInterruptSignals([])
  .build()

// Runs once per Lambda instance, when the module is loaded. It creates nothing, and checks the queue, topics and
// subscriptions that `bus provision` created at deploy time exist.
await bus.initialize()

// Pass a function, rather than bus.receive itself, so it keeps its `this`
export const handler: SQSHandler = event => bus.receive(event)
