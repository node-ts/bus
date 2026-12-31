import { BusInstance } from '@node-ts/bus-core'
import { AggregateAlreadyExists, Repository } from '@node-ts/ddd'
import { Order, OrderHasNoLines, OrderLine } from './order.js'

// #region route
/** PUT /orders/:orderId, where the client makes up the id */
export const putOrder = async (
  bus: BusInstance,
  orders: Repository<Order>,
  orderId: string,
  lines: OrderLine[]
): Promise<Response> => {
  try {
    await bus.transaction(async ctx =>
      orders.add(ctx, Order.place(orderId, lines))
    )
    return new Response(null, { status: 201 })
  } catch (error) {
    // Nothing was saved or published
    if (error instanceof OrderHasNoLines) {
      return new Response(error.message, { status: 422 })
    }
    if (error instanceof AggregateAlreadyExists) {
      return new Response(error.message, { status: 409 })
    }
    throw error
  }
}
// #endregion route
