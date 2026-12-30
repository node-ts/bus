import { Module } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { BusModule } from '@node-ts/bus-nestjs'
import { HealthController } from './health.controller.js'
import { HoldExpired, ReserveRoom, RoomReserved } from './messages.js'
import { createPersistence } from './persistence.js'
import { ReservationsModule } from './reservations/reservations.module.js'
import { createTransport } from './transport.js'

@Module({
  imports: [
    // The environment wins over these files, and .env.local over .env
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env']
    }),
    // Starts and stops the bus with the application, with the handlers and workflows of every module
    BusModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (bus, config: ConfigService) =>
        bus
          .withTransport(createTransport(config))
          .withPersistence(createPersistence(config))
          // Saves workflows and what handlers send in one transaction, and handles a message that arrives twice only once
          .withOutbox()
          // What this service sends, so that provisioning prepares the transport for it
          .withSentMessages(ReserveRoom, RoomReserved, HoldExpired)
          // Doesn't start if provisioning hasn't prepared the transport for one of them
          .withResourceVerification({ sentMessages: true })
          // Kubernetes, and stop_grace_period in compose.yaml, end the process after 30 seconds
          .withShutdownTimeout(25_000)
    }),
    ReservationsModule
  ],
  controllers: [HealthController]
})
export class AppModule {}
