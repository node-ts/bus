import { Bus, BusState } from '@node-ts/bus-core'
import { createServer } from 'node:http'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'

// #region readiness
const bus = Bus.configure().withHandler(reserveRoomHandler).build()

createServer((_request, response) => {
  response.writeHead(bus.state === BusState.Started ? 200 : 503).end(bus.state)
})
  .listen(8080)
  // Lets the process end once the bus has shut down
  .unref()

await bus.initialize()
await bus.start()
// #endregion readiness
