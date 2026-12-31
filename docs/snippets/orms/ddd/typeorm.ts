import { AggregateStore, TransactionMissing } from '@node-ts/ddd'
import { EntityManager, EntitySchema } from 'typeorm'
import { OrderState } from '../../ddd/order.js'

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

/** `dataSource.manager` has the same type, and would save the order outside your transaction */
const checkTransaction = (manager: EntityManager): void => {
  if (!manager.queryRunner?.isTransactionActive) {
    throw new TransactionMissing('Order')
  }
}

export const orderStore: AggregateStore<OrderState, EntityManager> = {
  async load(manager, id) {
    checkTransaction(manager)
    const row = await manager.findOneBy(orderEntity, { id })
    if (!row) {
      return undefined
    }
    const { version, note, ...order } = row
    return { state: note === null ? order : { ...order, note }, version }
  },

  async insert(manager, state, version) {
    checkTransaction(manager)
    const { raw } = await manager
      .createQueryBuilder()
      .insert()
      .into(orderEntity)
      .values({ ...state, version })
      .orIgnore()
      .returning('id')
      .execute()
    return raw.length === 1
  },

  async update(manager, { id, ...order }, { from, to }) {
    const { affected } = await manager.update(
      orderEntity,
      { id, version: from },
      // TypeORM leaves out what's undefined, so clear the note with null
      { ...order, note: order.note ?? null, version: to }
    )
    return affected === 1
  }
}
