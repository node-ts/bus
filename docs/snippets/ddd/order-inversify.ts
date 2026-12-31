import {
  Bus,
  ClassConstructor,
  Handler,
  HandlerContext
} from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { Container, injectable } from 'inversify'
import * as messages from './messages.js'
import { orderRepository } from './order-repository.js'
import { orderStore } from './order-store.js'
import { Orders } from './orders.js'

@injectable()
export class CancelOrderHandler implements Handler<messages.CancelOrder> {
  constructor(private readonly orders: Orders) {}

  get messageType() {
    return messages.CancelOrder
  }

  async handle(
    { orderId, reason }: messages.CancelOrder,
    _attributes: MessageAttributes,
    ctx: HandlerContext
  ) {
    await this.orders.change(ctx, orderId, order => order.cancel(reason))
  }
}

// #region container
const container = new Container()
container.bind(Orders).toConstantValue(orderRepository(orderStore))
container.bind(CancelOrderHandler).toSelf()

export const configuration = Bus.configure()
  .withContainer({
    get: <T>(type: ClassConstructor<T>) => container.get<T>(type),
    isRegistered: type => container.isBound(type)
  })
  .withHandler(CancelOrderHandler)
// #endregion container
