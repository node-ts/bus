import { Module } from '@nestjs/common'
import { BusModule } from '@node-ts/bus-nestjs'
import { reservationWorkflow } from './reservation.workflow.js'
import { ReservationsController } from './reservations.controller.js'
import { ReserveRoomHandler } from './reserve-room.handler.js'

@Module({
  // Workflows and handlers that are functions are listed here. Class handlers are providers, found by @BusHandler().
  imports: [BusModule.forFeature({ workflows: [reservationWorkflow] })],
  controllers: [ReservationsController],
  providers: [ReserveRoomHandler]
})
export class ReservationsModule {}
