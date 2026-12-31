import { Bus, handlerFor } from '@node-ts/bus-core'
import { MessageOf } from '@node-ts/bus-messages'
import { openTelemetry } from '@node-ts/bus-opentelemetry'
import { metrics, trace } from '@opentelemetry/api'
import { ReserveRoom } from './messages/index.js'
import { reservationService } from './services/index.js'

// #region handler-name
// The handler span is named "reserveRoom". An inline arrow function would be "anonymous".
const reserveRoom = async ({
  roomId,
  bookingId
}: MessageOf<typeof ReserveRoom>) =>
  reservationService.reserveRoom(roomId, bookingId)

Bus.configure().withHandler(handlerFor(ReserveRoom, reserveRoom))
// #endregion handler-name

// #region providers
// Any provider from your OpenTelemetry setup, such as one per bus
const tracerProvider = trace.getTracerProvider()
const meterProvider = metrics.getMeterProvider()

Bus.configure().withMiddleware(openTelemetry({ tracerProvider, meterProvider }))
// #endregion providers
