import { Bus, handlerContext, handlerFor } from '@node-ts/bus-core'
import { messageAttributes } from '@node-ts/bus-messages'
import { openTelemetry } from '@node-ts/bus-opentelemetry'
import { deepStrictEqual } from 'node:assert'
import { pino } from 'pino'
import { ReserveRoom } from './messages/index.js'
import { reservationService } from './services/index.js'

// #region pino
const logger = pino({ base: { service: 'reservations', version: '1.4.2' } })

const bus = Bus.configure()
  .withWideEvents(event =>
    logger[event.error ? 'error' : 'info'](event, 'Message settled')
  )
  .build()
// #endregion pino

// #region fields
export const reserveRoomHandler = handlerFor(
  ReserveRoom,
  // Named, since events and spans list the names of the handlers
  async function reserveRoom({ roomId, bookingId }, _attributes, ctx) {
    ctx.addWideEventFields?.({ roomId, bookingId })
    const started = performance.now()
    await reservationService.reserveRoom(roomId, bookingId)
    ctx.addWideEventFields?.({ reserveMs: performance.now() - started })
  }
)
// #endregion fields

// #region sampling
Bus.configure().withWideEvents(event => logger.info(event, 'Message settled'), {
  // 1% of the messages that were handled
  sampleSuccesses: 0.01,
  // ... and all of those that took over a second
  slowerThanMs: 1_000
})
// #endregion sampling

// #region honeycomb
Bus.configure().withWideEvents(
  event => logger.info({ ...event, samplerate: 1 / event.sampleRate }),
  { sampleSuccesses: 0.01 }
)
// #endregion honeycomb

// #region error-text
Bus.configure().withWideEvents(({ error, settlementError, ...event }) =>
  logger.info({
    ...event,
    errorName: error?.name,
    settlementErrorName: settlementError?.name
  })
)
// #endregion error-text

// #region opentelemetry
Bus.configure().withHandler(reserveRoomHandler).withMiddleware(openTelemetry())
// #endregion opentelemetry

// #region testing
const ctx = handlerContext()
await reserveRoomHandler.messageHandler(
  new ReserveRoom('room-1', 'booking-1'),
  messageAttributes(),
  ctx
)
deepStrictEqual(ctx.wideEventFields.roomId, 'room-1')
// #endregion testing

await bus.initialize()
