import { Container } from 'inversify'
import { ReserveRoomHandler } from './reserve-room-handler.js'
import { RoomCalendar } from './room-calendar.js'
import { WelcomeEmailHandler } from './welcome-email-handler.js'

export const container = new Container()
container.bind(RoomCalendar).toSelf().inSingletonScope()
container.bind(ReserveRoomHandler).toSelf()
container.bind(WelcomeEmailHandler).toSelf()
