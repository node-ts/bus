import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { handlerFor, InMemoryQueue } from '@node-ts/bus-core'
import { BusModule } from '@node-ts/bus-nestjs'
import request from 'supertest'
import { RoomReserved } from '../messages.js'
import { ReservationsModule } from './reservations.module.js'

describe('ReservationsModule', () => {
  // The bus runs in memory, without a broker or database
  const queue = new InMemoryQueue()
  const events: RoomReserved[] = []
  let app: INestApplication

  beforeAll(async () => {
    const module = await Test.createTestingModule({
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
    app = module.createNestApplication()
    // Starts the bus
    await app.init()
  })

  afterAll(() => app.close())

  it('should reserve the room it is asked for', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/rooms/room-1/reservations')
      .expect(202)

    // Waits until every message is handled
    await queue.idle()
    expect(events).toEqual([
      RoomReserved({ roomId: 'room-1', bookingId: body.bookingId })
    ])
  })
})
