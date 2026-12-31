import { Injectable, Module } from '@nestjs/common'
import { Handler, HandlerContext } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { BusHandler } from '@node-ts/bus-nestjs'
import { postgresTransaction } from '@node-ts/bus-postgres'
import { contextStore } from '@node-ts/ddd'
import * as messages from './messages.js'
import { orderRepository } from './order-publishing.js'
import { orderStore } from './order-store.js'
import { Orders } from './orders.js'

// #region module
@BusHandler()
@Injectable()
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
    await this.orders.change(ctx, orderId, order => order.cancel({ reason }))
  }
}

@Module({
  providers: [
    {
      provide: Orders,
      useFactory: () =>
        orderRepository(contextStore(orderStore, postgresTransaction))
    },
    CancelOrderHandler
  ]
})
export class OrdersModule {}
// #endregion module
