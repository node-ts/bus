import { Bus } from '@node-ts/bus-core'
import { createServer } from 'node:http'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'

// #region probes
const bus = Bus.configure().withHandler(reserveRoomHandler).build()

createServer(({ url }, response) => {
  const { live, ready } = bus.health()
  const isHealthy = url === '/live' ? live : ready
  response.writeHead(isHealthy ? 200 : 503).end()
})
  .listen(8080)
  // Lets the process end once the bus has shut down
  .unref()

await bus.initialize()
await bus.start()
// #endregion probes

// #region stuck
const LONGEST_HANDLER_MS = 30 * 60_000

export const hasStuckHandler = () =>
  bus.health().handling.longestMs > LONGEST_HANDLER_MS
// #endregion stuck
