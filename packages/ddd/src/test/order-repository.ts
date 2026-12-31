import { AggregateStore } from '../aggregate-store'
import { defineRepository } from '../define-repository'
import { Repository } from '../repository'
import { Translations } from '../translations'
import * as messages from './messages'
import { Order, OrderEvent, OrderState } from './order'

export const publish: Translations<OrderState, OrderEvent> = {
  OrderPlaced: ({ numLines }, { id }) =>
    messages.OrderPlaced({ orderId: id, numLines }),
  OrderPaid: (_event, { id }) => messages.OrderPaid({ orderId: id }),
  OrderCancelled: (_event, { id }) => messages.OrderCancelled({ orderId: id }),
  NoteChanged: 'private'
}

export const orderRepository = (
  store: AggregateStore<OrderState>,
  translations = publish
): Repository<Order> =>
  defineRepository<Order>({
    name: 'Order',
    aggregate: Order,
    store,
    publish: translations
  })
