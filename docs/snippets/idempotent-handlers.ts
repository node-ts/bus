import { handlerFor } from '@node-ts/bus-core'
import { Pool } from 'pg'
import {
  OrderShipped,
  PaymentReceived,
  RequestPayment,
  ShipOrder
} from './messages/index.js'
import { paymentProvider } from './services/index.js'

const pool = new Pool({
  connectionString: 'postgres://postgres:password@localhost:5432/postgres'
})

// #region own-key
// order_id is the primary key of the shipments table
export const shipOrderHandler = handlerFor(
  ShipOrder,
  async ({ orderId }, _attributes, ctx) => {
    await pool.query(
      'insert into shipments (order_id) values ($1) on conflict (order_id) do nothing',
      [orderId]
    )
    // Even if the row was there, since an earlier try may have stopped here
    await ctx.publish(OrderShipped({ orderId }), {
      messageId: `order-shipped:${orderId}`
    })
  }
)
// #endregion own-key

// #region provider-key
export const requestPaymentHandler = handlerFor(
  RequestPayment,
  async ({ orderId, amount }, _attributes, ctx) => {
    // The provider charges once for each key, however often it's asked
    await paymentProvider.charge({
      amount,
      idempotencyKey: `charge:${orderId}`
    })
    await ctx.publish(PaymentReceived({ orderId }), {
      messageId: `payment-received:${orderId}`
    })
  }
)
// #endregion provider-key
