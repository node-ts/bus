import { Bus, BusConfiguration } from '@node-ts/bus-core'
import { HoldExpired, ReserveRoom, RoomReserved } from './messages.js'
import { createPersistence } from './persistence.js'
import { reservationWorkflow } from './reservation-workflow.js'
import { reserveRoomHandler } from './reserve-room-handler.js'
import { createTransport } from './transport.js'

/**
 * Configures the bus, for index.ts to run and `npm run provision` to create its queues and tables
 */
export const busConfiguration = (): BusConfiguration =>
  Bus.configure()
    .withTransport(createTransport())
    .withPersistence(createPersistence())
    // Saves workflows and what handlers send in one transaction, and handles a message that arrives twice only once
    .withOutbox()
    .withHandler(reserveRoomHandler)
    .withWorkflow(reservationWorkflow)
    // What this service sends, so that provisioning prepares the transport for it
    .withSentMessages(ReserveRoom, RoomReserved, HoldExpired)
    // Doesn't start if provisioning hasn't prepared the transport for one of them
    .withResourceVerification({ sentMessages: true })
    // Kubernetes, and stop_grace_period in compose.yaml, end the process after 30 seconds
    .withShutdownTimeout(25_000)
