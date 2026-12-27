import { Module } from '@nestjs/common'
import { BusModule } from '@node-ts/bus-nestjs'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { ChargeCreditCardHandler } from './charge-credit-card-handler.js'
import { PaymentGateway } from './payment-gateway.js'

@Module({
  imports: [
    BusModule.forRoot({
      configure: bus =>
        bus.withTransport(
          new RabbitMqTransport({
            queueName: 'payments-service',
            deadLetterQueueName: 'payments-service-dead-letter',
            connectionString: 'amqp://guest:guest@localhost'
          })
        )
    })
  ],
  providers: [ChargeCreditCardHandler, PaymentGateway]
})
export class AppModule {}
