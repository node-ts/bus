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
