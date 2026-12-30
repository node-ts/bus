import { Bus, handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { ReserveRoom } from './messages/reserve-room.js'

const ImportRooms = defineCommand('my-app/import-rooms')<{ url: string }>()
declare const saveRooms: (rooms: string) => Promise<void>

// #region dispose
const bus = Bus.configure().withHandler(reserveRoomHandler).build()
await bus.initialize()
await bus.start()

const server = createServer((_request, response) => {
  bus.send(new ReserveRoom(randomUUID(), randomUUID())).then(
    () => response.writeHead(202).end(),
    () => response.writeHead(500).end()
  )
}).listen(3000)

const shutDown = () => {
  // The bus has stopped receiving by itself. Requests that are still in progress can send.
  server.close(() => {
    // Waits for the messages being handled, then closes the connections, so the process can end
    bus.dispose().catch(error => {
      console.error('Failed to shut down the bus', error)
      process.exitCode = 1
    })
  })
}

process.once('SIGINT', shutDown)
process.once('SIGTERM', shutDown)
// #endregion dispose

// #region signals
// Also shut down on SIGUSR2, as well as the default SIGINT and SIGTERM
Bus.configure().withInterruptSignals(['SIGINT', 'SIGTERM', 'SIGUSR2'])
// #endregion signals

// #region timeout
// Kubernetes kills the process 30 seconds after it was told to stop
Bus.configure().withShutdownTimeout(25_000)
// #endregion timeout

// #region signal
const importRoomsHandler = handlerFor(
  ImportRooms,
  async ({ url }, _attributes, ctx) => {
    // Rejects when the bus is about to stop, so the message goes back to the queue
    const response = await fetch(url, { signal: ctx.signal ?? null })
    await saveRooms(await response.text())
  }
)
// #endregion signal

Bus.configure().withHandler(importRoomsHandler)
