# @node-ts/bus-nestjs

The [NestJS](https://nestjs.com) module for [@node-ts/bus](https://node-ts.github.io/bus), a service bus for Node.js: reliable events and sagas between TypeScript services, on the broker and database you already run. Class handlers and workflows are providers, resolved from Nest's container with their dependencies, and the bus is started and stopped with the application.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-nestjs)](https://www.npmjs.com/package/@node-ts/bus-nestjs)

**[Documentation](https://node-ts.github.io/bus/guide/nestjs)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-nestjs/CHANGELOG.md)

## Installation

Requires Node.js 24 or later. Works with NestJS 11 and 12.

```sh
npm i @node-ts/bus-nestjs @node-ts/bus-core @node-ts/bus-messages @node-ts/bus-rabbitmq
```

It needs [@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core), which is the bus itself. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages your services send. [@node-ts/bus-rabbitmq](https://www.npmjs.com/package/@node-ts/bus-rabbitmq) is the transport in this example: install [the one for your broker](https://node-ts.github.io/bus/transports) instead.

## Usage

Class handlers are providers, found by `@BusHandler()`. This one handles a `ChargeCreditCard` [message](https://node-ts.github.io/bus/guide/messages#declaring-messages):

<!-- <<< @/snippets/nestjs/charge-credit-card-handler.ts -->

```ts
import { Injectable } from '@nestjs/common'
import { Handler } from '@node-ts/bus-core'
import { BusHandler } from '@node-ts/bus-nestjs'
import { ChargeCreditCard } from '../messages/charge-credit-card.js'
import { PaymentGateway } from './payment-gateway.js'

@BusHandler()
@Injectable()
export class ChargeCreditCardHandler implements Handler<ChargeCreditCard> {
  constructor(private readonly gateway: PaymentGateway) {}

  get messageType() {
    return ChargeCreditCard
  }

  async handle({ creditCardToken, amount }: ChargeCreditCard) {
    await this.gateway.charge(creditCardToken, amount)
  }
}
```

Register the bus once, in the root module:

<!-- <<< @/snippets/nestjs/app-module.ts -->

```ts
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
```

The bus is initialized and started when the application bootstraps. Call `app.enableShutdownHooks()` so a `SIGTERM` stops it gracefully:

<!-- <<< @/snippets/nestjs/main.ts -->

```ts
import { NestFactory } from '@nestjs/core'
import { AppModule } from './app-module.js'

const app = await NestFactory.create(AppModule)
// Without it, a SIGTERM ends the process without stopping the bus, so the messages it's handling are retried
app.enableShutdownHooks()
await app.listen(3000)
```

A message with a field that JSON can't restore, such as a `Date`, needs [generated message types](https://node-ts.github.io/bus/guide/nestjs#messages-that-need-generated-types). `@BusHandler()` doesn't compile without them, and the error names the field.

## Learn more

- [NestJS](https://node-ts.github.io/bus/guide/nestjs): function handlers, workflows, several buses, the lifecycle, request scope, provisioning and testing
- [Dependency injection](https://node-ts.github.io/bus/guide/dependency-injection)
- [Provisioning](https://node-ts.github.io/bus/guide/provisioning)
