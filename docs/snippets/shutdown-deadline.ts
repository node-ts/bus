import { Bus, handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'

const ImportRooms = defineCommand('my-app/import-rooms')<{ url: string }>()
declare const saveRooms: (rooms: string) => Promise<void>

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
