import { randomUUID } from 'node:crypto'
import { Pool, PoolClient } from 'pg'
import { defineRepository } from './define-repository'
import { AggregateChangedConcurrently, AggregateNotFound } from './error'
import {
  CREATE_ORDERS,
  inTransaction,
  Order,
  OrderAlreadyPaid,
  OrderPaid,
  POSTGRES_URL,
  postgresOrderStore
} from './test'

const schemaName = 'ddd_own_transaction_tests'

// A repository without `publish`, as an application without a bus uses it
describe('defineRepository in a transaction of your own', () => {
  const sut = defineRepository({
    name: 'Order',
    aggregate: Order,
    store: postgresOrderStore
  })
  let pool: Pool

  const savedOrder = async (orderId: string): Promise<unknown> => {
    const { rows } = await pool.query<object>(
      'select status, note, version from orders where id = $1',
      [orderId]
    )
    return rows[0]
  }

  const givenOrder = async (): Promise<string> => {
    const orderId = randomUUID()
    await inTransaction(pool, async client =>
      sut.add(client, Order.place({ id: orderId }))
    )
    return orderId
  }

  /** Has someone else pay for an order once `client` has loaded it, so that its own change comes too late */
  const cancelTooLate = async (
    client: PoolClient,
    orderId: string
  ): Promise<unknown> => {
    const overtaken = defineRepository({
      name: 'Order',
      aggregate: Order,
      store: {
        ...postgresOrderStore,
        load: async (tx: PoolClient, id: string) => {
          const loaded = await postgresOrderStore.load(tx, id)
          await inTransaction(pool, async other =>
            sut.change(other, id, order => order.pay())
          )
          return loaded
        }
      }
    })
    return overtaken.change(client, orderId, order =>
      order.cancel({ reason: 'Too slow' })
    )
  }

  beforeAll(async () => {
    pool = new Pool({
      connectionString: POSTGRES_URL,
      options: `-c search_path=${schemaName}`
    })
    await pool.query(
      `drop schema if exists ${schemaName} cascade; create schema ${schemaName}; ${CREATE_ORDERS};
       create table audit (order_id text not null, event jsonb not null)`
    )
  })

  afterAll(async () => {
    await pool.query(`drop schema if exists ${schemaName} cascade`)
    await pool.end()
  })

  describe('when the transaction is committed', () => {
    it('should keep the change, and what was written about its events', async () => {
      const orderId = await givenOrder()
      const { events } = await inTransaction(pool, async client => {
        const change = await sut.change(client, orderId, order => order.pay())
        for (const event of change.events) {
          await client.query('insert into audit values ($1, $2)', [
            orderId,
            JSON.stringify(event)
          ])
        }
        return change
      })
      const { rows } = await pool.query(
        'select event from audit where order_id = $1',
        [orderId]
      )
      expect(events).toEqual([new OrderPaid()])
      expect(rows).toEqual([{ event: { type: 'OrderPaid' } }])
      expect(await savedOrder(orderId)).toMatchObject({
        status: 'paid',
        version: 2
      })
    })
  })

  describe('when the work fails after the change', () => {
    it('should keep nothing', async () => {
      const orderId = await givenOrder()
      const failure = new Error('Fails after the change')
      const work = inTransaction(pool, async client => {
        await sut.change(client, orderId, order => order.pay())
        throw failure
      })
      await expect(work).rejects.toBe(failure)
      expect(await savedOrder(orderId)).toMatchObject({ version: 1 })
    })
  })

  describe('when someone else saved the aggregate since', () => {
    it('should refuse the change, and let it be tried again', async () => {
      const orderId = await givenOrder()
      const work = inTransaction(pool, async client =>
        cancelTooLate(client, orderId)
      )
      await expect(work).rejects.toBeInstanceOf(AggregateChangedConcurrently)
      const again = inTransaction(pool, async client =>
        sut.change(client, orderId, order =>
          order.cancel({ reason: 'Too slow' })
        )
      )
      await expect(again).rejects.toBeInstanceOf(OrderAlreadyPaid)
      expect(await savedOrder(orderId)).toMatchObject({
        status: 'paid',
        version: 2
      })
    })
  })

  describe('when a request is repeated several times at once', () => {
    it('should do nothing each time, and leave the version as it is', async () => {
      const orderId = await givenOrder()
      const cancel = async (): Promise<unknown> =>
        inTransaction(pool, async client =>
          sut.change(client, orderId, order =>
            order.cancel({ reason: 'Too slow' })
          )
        )
      await cancel()
      await Promise.all([cancel(), cancel(), cancel(), cancel()])
      expect(await savedOrder(orderId)).toMatchObject({
        status: 'cancelled',
        version: 2
      })
    })
  })

  describe('when an error is caught, and the transaction is committed', () => {
    it('should keep the changes before and after it, and nothing of the one that failed', async () => {
      const refused = await givenOrder()
      const kept = await givenOrder()
      await inTransaction(pool, async client => {
        await sut.change(client, kept, order =>
          order.changeNote({ note: 'Before' })
        )
        await cancelTooLate(client, refused).catch(() => undefined)
        await sut.change(client, kept, order => order.pay())
      })
      expect(await savedOrder(refused)).toMatchObject({
        status: 'paid',
        version: 2
      })
      expect(await savedOrder(kept)).toEqual({
        status: 'paid',
        note: 'Before',
        version: 3
      })
    })

    it('should have ended the other calls of a Promise.all(), so none runs after the commit', async () => {
      const orderIds = [await givenOrder(), await givenOrder()]
      let caught: unknown
      await inTransaction(pool, async client => {
        await Promise.all(
          ['none', ...orderIds].map(async id =>
            sut.change(client, id, order => order.pay())
          )
        ).catch((error: unknown) => {
          caught = error
        })
      })
      expect(caught).toBeInstanceOf(AggregateNotFound)
      for (const orderId of orderIds) {
        expect(await savedOrder(orderId)).toMatchObject({ status: 'paid' })
      }
    })
  })
})
