import { AggregateStore } from '@node-ts/ddd'
import { EntitySchema } from 'typeorm'
import { OrderState } from '../../ddd/order.js'
import { transactionManager } from '../typeorm.js'

interface OrderRow extends Omit<OrderState, 'note'> {
  note: string | null
  version: number
}

/** Add it to the `entities` of your data source */
export const orderEntity = new EntitySchema<OrderRow>({
  name: 'Order',
  tableName: 'orders',
  columns: {
    id: { type: 'text', primary: true },
    lines: { type: 'jsonb' },
    status: { type: 'text' },
    note: { type: 'text', nullable: true },
    version: { type: 'integer' }
  }
})

export const orderStore: AggregateStore<OrderState> = {
  async load(ctx, id) {
    const row = await transactionManager(ctx).findOneBy(orderEntity, { id })
    if (!row) {
      return undefined
    }
    const { version, note, ...order } = row
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(ctx, state, version) {
    const { raw } = await transactionManager(ctx)
      .createQueryBuilder()
      .insert()
      .into(orderEntity)
      .values({ ...state, version })
      .orIgnore()
      .returning('id')
      .execute()
    return raw.length === 1
  },

  async update(ctx, { id, ...order }, { from, to }) {
    const { affected } = await transactionManager(ctx).update(
      orderEntity,
      { id, version: from },
      // TypeORM leaves out what's undefined, so clear the note with null
      { ...order, note: order.note ?? null, version: to }
    )
    return affected === 1
  }
}
