import { Bus, BusConfiguration } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import { BusSqsLambdaReceiver } from '@node-ts/bus-sqs-lambda'
import { env } from './env.js'
import { ReserveRoom, RoomReserved } from './messages.js'
import { reserveRoomHandler } from './reserve-room-handler.js'

export const QUEUE_NAME = 'reservations'

/**
 * Configures the bus, for function.ts to run and `npm run provision` to create its queue and topics
 */
export const busConfiguration = (): BusConfiguration =>
  Bus.configure()
    .withTransport(
      new SqsTransport({
        awsRegion: env('AWS_REGION'),
        awsAccountId: env('AWS_ACCOUNT_ID'),
        queueName: QUEUE_NAME,
        deadLetterQueueName: `${QUEUE_NAME}-dead-letter`
      })
    )
    // Lambda reads the queue, and passes each batch to the bus
    .withReceiver(new BusSqsLambdaReceiver({ reportBatchItemFailures: true }))
    // Lambda decides when the process ends
    .withInterruptSignals([])
    .withHandler(reserveRoomHandler)
    .withSentMessages(ReserveRoom, RoomReserved)
    // Doesn't start if provisioning hasn't prepared the transport for one of them
    .withResourceVerification({ sentMessages: true })
