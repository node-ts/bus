import { Injectable, Module } from '@nestjs/common'
import { Pool } from 'pg'
import { inTransaction } from './in-transaction.js'
import { orders } from './order-repository.js'
import { Orders } from './orders.js'

// #region module
@Injectable()
export class OrderService {
  constructor(
    private readonly pool: Pool,
    private readonly orders: Orders
  ) {}

  async cancel({ orderId, reason }: { orderId: string; reason: string }) {
    return inTransaction(this.pool, client =>
      this.orders.change(client, orderId, order => order.cancel({ reason }))
    )
  }
}

@Module({
  providers: [
    {
      provide: Pool,
      useFactory: () => new Pool({ connectionString: process.env.DATABASE_URL })
    },
    { provide: Orders, useValue: orders },
    OrderService
  ],
  exports: [OrderService]
})
export class OrdersModule {}
// #endregion module
