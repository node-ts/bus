import 'reflect-metadata'

import { Bus, type ClassConstructor } from '@node-ts/bus-core'
import { container } from './container.js'
import { ReserveRoom } from './messages.js'
import { ReserveRoomHandler } from './reserve-room-handler.js'
import { WelcomeEmailHandler } from './welcome-email-handler.js'

const bus = Bus.configure()
  .withContainer({
    get: <T>(type: ClassConstructor<T>) => container.get<T>(type),
    // Has the bus fail as it starts if a handler isn't bound, rather than on its first message
    isRegistered: type => container.isBound(type)
  })
  .withHandler(ReserveRoomHandler)
  .withHandler(WelcomeEmailHandler)
  .build()

await bus.initialize()
await bus.start()
console.log('Waiting for messages. Press Ctrl+C to stop.')

await bus.send(ReserveRoom({ roomId: 'room-1', bookingId: 'booking-1' }))
