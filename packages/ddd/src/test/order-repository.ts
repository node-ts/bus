import { AggregateStore } from '../aggregate-store'
import { BusContext } from '../bus-context'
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

/** Publishes its events */
export const orderRepository = (
  store: AggregateStore<OrderState, BusContext>,
  translations = publish
): Repository<Order, BusContext> =>
  defineRepository({
    name: 'Order',
    aggregate: Order,
    store,
    publish: translations
  })
