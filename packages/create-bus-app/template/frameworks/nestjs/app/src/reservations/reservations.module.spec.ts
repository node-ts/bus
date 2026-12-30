import { Test, TestingModule } from '@nestjs/testing'
import { handlerFor, InMemoryQueue } from '@node-ts/bus-core'
import { BusModule } from '@node-ts/bus-nestjs'
import { RoomReserved } from '../messages.js'
import { ReservationsController } from './reservations.controller.js'
import { ReservationsModule } from './reservations.module.js'

describe('ReservationsModule', () => {
  // The bus runs in memory, without a broker or database
  const queue = new InMemoryQueue()
  const events: RoomReserved[] = []
  let app: TestingModule

  beforeAll(async () => {
    app = await Test.createTestingModule({
      imports: [
        BusModule.forRoot({
          configure: bus =>
            bus
              .withTransport(queue)
              .withHandler(
                handlerFor(RoomReserved, event => void events.push(event))
              )
        }),
        ReservationsModule
      ]
    }).compile()
    // Starts the bus
    await app.init()
  })

  afterAll(() => app.close())

  it('should reserve the room it is asked for', async () => {
    const { bookingId } = await app
      .get(ReservationsController)
      .reserveRoom('room-1')

    // Waits until every message is handled
    await queue.idle()
    expect(events).toEqual([new RoomReserved('room-1', bookingId)])
  })
})
