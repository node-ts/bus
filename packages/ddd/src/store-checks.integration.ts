import { Bus, BusInstance, Logger } from '@node-ts/bus-core'
import {
  PostgresPersistence,
  postgresTestTransaction,
  postgresTransaction
} from '@node-ts/bus-postgres'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { AggregateStore } from './aggregate-store'
import { StoreCheckFailed } from './error'
import { inMemoryStore } from './in-memory-store'
import { StoreCheckOptions, storeChecks } from './store-checks'
import {
  CREATE_ORDERS,
  OrderState,
  POSTGRES_URL,
  postgresOrderStore
} from './test'

jest.setTimeout(20_000)

const schemaName = 'ddd_store_tests'
const connection = {
  connectionString: POSTGRES_URL,
  options: `-c search_path=${schemaName}`
}

const states: Pick<StoreCheckOptions<OrderState>, 'create' | 'change'> = {
  create: () => ({
    id: randomUUID(),
    status: 'awaiting-payment',
    lines: [{ sku: 'kettle', quantity: 2 }],
    note: 'Ring twice'
  }),
  change: ({ id }) => ({
    id,
    status: 'paid',
    lines: [{ sku: 'toaster', quantity: 1 }]
  })
}

describe('storeChecks', () => {
  let pool: Pool
  let bus: BusInstance

  const transaction: StoreCheckOptions<OrderState>['transaction'] =
    async work => bus.transaction(work)

  /**
   * The checks that a store fails
   */
  const failedChecks = async (
    options: Partial<StoreCheckOptions<OrderState>>
  ): Promise<string[]> => {
    const failed: string[] = []
    for (const { name, run } of storeChecks({
      store: postgresOrderStore,
      transaction,
      ...states,
      ...options
    })) {
      await run().catch((error: unknown) => {
        expect(error).toBeInstanceOf(StoreCheckFailed)
        failed.push(name)
      })
    }
    return failed
  }

  beforeAll(async () => {
    pool = new Pool(connection)
    await pool.query(
      `drop schema if exists ${schemaName} cascade; create schema ${schemaName}; ${CREATE_ORDERS}; create table keyless_orders (like orders)`
    )
    bus = Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withPersistence(new PostgresPersistence({ connection, schemaName }))
      .withOutbox()
      .withAutoProvision()
      .asSendOnly()
      .build()
    await bus.initialize()
  })

  afterAll(async () => {
    await bus.dispose()
    await pool.query(`drop schema if exists ${schemaName} cascade`)
    await pool.end()
  })

  describe('when the store does what it should', () => {
    it.each(storeChecks({ store: postgresOrderStore, transaction, ...states }))(
      '$name',
      async ({ run }) => {
        await expect(run()).resolves.toBeUndefined()
      }
    )
  })

  describe('when the store locks the row as it loads it', () => {
    it('should pass every check, and not wait for good', async () => {
      const load: typeof postgresOrderStore.load = async (ctx, id) => {
        await postgresTransaction(ctx).query(
          'select 1 from orders where id = $1 for update',
          [id]
        )
        return postgresOrderStore.load(ctx, id)
      }
      expect(
        await failedChecks({ store: { ...postgresOrderStore, load } })
      ).toEqual([])
    })
  })

  describe('when the store is in memory', () => {
    it('should only fail the check of a rollback', async () => {
      const store = inMemoryStore<OrderState>()
      const load: typeof store.load = async (ctx, id) => {
        const loaded = await store.load(ctx, id)
        // Jest runs tests in a realm of its own, and structuredClone() returns objects of another
        return loaded && (JSON.parse(JSON.stringify(loaded)) as typeof loaded)
      }
      expect(await failedChecks({ store: { ...store, load } })).toEqual([
        'should keep nothing when the transaction is rolled back'
      ])
    })
  })

  describe('when the store has a mistake', () => {
    const query = async (
      ctx: Parameters<AggregateStore<OrderState>['load']>[0],
      sql: string,
      values: unknown[]
    ): Promise<boolean> => {
      const { rowCount } = await postgresTransaction(ctx).query(sql, values)
      return !!rowCount
    }

    const UPDATE = 'update orders set status = $2, lines = $3, note = $4'

    const mistakes: {
      name: string
      store: Partial<AggregateStore<OrderState>>
      fails: string
    }[] = [
      {
        name: 'does not compare the version',
        store: {
          update: async (ctx, { id, status, lines, note }, { to }) =>
            query(ctx, `${UPDATE}, version = $5 where id = $1`, [
              id,
              status,
              JSON.stringify(lines),
              note,
              to
            ])
        },
        fails: 'should let only one of two changes at once through'
      },
      {
        name: 'compares the version in a query of its own',
        store: {
          update: async (ctx, { id, status, lines, note }, { from, to }) =>
            (await query(
              ctx,
              'select 1 from orders where id = $1 and version = $2',
              [id, from]
            )) &&
            query(ctx, `${UPDATE}, version = $5 where id = $1`, [
              id,
              status,
              JSON.stringify(lines),
              note,
              to
            ])
        },
        fails: 'should let only one of two changes at once through'
      },
      {
        name: 'runs a query outside the transaction',
        store: {
          insert: async (_ctx, { id, status, lines, note }, version) => {
            const { rowCount } = await pool.query(
              `insert into orders (id, status, lines, note, version) values ($1, $2, $3, $4, $5)
               on conflict do nothing`,
              [id, status, JSON.stringify(lines), note, version]
            )
            return rowCount === 1
          }
        },
        fails: 'should keep nothing when the transaction is rolled back'
      },
      {
        name: 'forgets a field',
        store: {
          update: async (ctx, { id, status, lines }, { from, to }) =>
            query(
              ctx,
              `update orders set status = $2, lines = $3, version = $4
               where id = $1 and version = $5`,
              [id, status, JSON.stringify(lines), to, from]
            )
        },
        fails: 'should load what was updated, and leave the others alone'
      },
      {
        name: 'updates every aggregate of that version',
        store: {
          update: async (_ctx, { status, lines, note }, { from, to }) =>
            query(
              _ctx,
              `update orders set status = $1, lines = $2, note = $3, version = $4
               where version = $5`,
              [status, JSON.stringify(lines), note, to, from]
            )
        },
        fails: 'should load what was updated, and leave the others alone'
      },
      {
        name: 'overwrites an aggregate with the same id',
        store: {
          insert: async (ctx, { id, status, lines, note }, version) =>
            query(
              ctx,
              `insert into orders (id, status, lines, note, version) values ($1, $2, $3, $4, $5)
               on conflict (id) do update set status = excluded.status`,
              [id, status, JSON.stringify(lines), note, version]
            )
        },
        fails:
          'should return false for an id that is taken, and keep what is there'
      },
      {
        name: 'returns null for a field that is missing',
        store: {
          load: async (ctx, id) => {
            const { rows } = await postgresTransaction(ctx).query(
              'select id, status, lines, note, version from orders where id = $1',
              [id]
            )
            const [row] = rows as [OrderState & { version: number }]
            if (!row) {
              return undefined
            }
            const { version, ...state } = row
            return { state, version }
          }
        },
        fails: 'should load what was updated, and leave the others alone'
      },
      {
        name: 'loads outside the transaction',
        store: {
          load: async (_ctx, id) =>
            postgresOrderStore.load(
              { transaction: postgresTestTransaction(pool) },
              id
            )
        },
        fails: 'should load what was inserted earlier in the transaction'
      },
      {
        name: 'writes before it compares the version',
        store: {
          update: async (ctx, state, version) => {
            await query(ctx, 'update orders set lines = $2 where id = $1', [
              state.id,
              JSON.stringify(state.lines)
            ])
            return postgresOrderStore.update(ctx, state, version)
          }
        },
        fails:
          'should return false for a version that is no longer the last, and keep what is there'
      },
      {
        name: 'always saves version 2',
        store: {
          update: async (ctx, state, { from }) =>
            postgresOrderStore.update(ctx, state, { from, to: 2 })
        },
        fails:
          'should return false for a version that is no longer the last, and keep what is there'
      },
      {
        name: 'only refuses the version it saves',
        store: {
          update: async (ctx, { id, status, lines, note }, { to }) =>
            query(
              ctx,
              `${UPDATE}, version = $5 where id = $1 and version <> $5`,
              [id, status, JSON.stringify(lines), note, to]
            )
        },
        fails:
          'should return false for a version that is no longer the last, and keep what is there'
      },
      {
        name: 'looks for the id before it inserts, without a unique key',
        store: {
          insert: async (ctx, { id, status, lines, note }, version) =>
            !(await query(ctx, 'select 1 from keyless_orders where id = $1', [
              id
            ])) &&
            query(
              ctx,
              `insert into keyless_orders (id, status, lines, note, version) values ($1, $2, $3, $4, $5)`,
              [id, status, JSON.stringify(lines), note, version]
            )
        },
        fails: 'should let only one of two inserts of an id at once through'
      },
      {
        name: 'inserts an aggregate that it should update',
        store: {
          update: async (ctx, state, version) =>
            (await postgresOrderStore.update(ctx, state, version)) ||
            postgresOrderStore.insert(ctx, state, version.to)
        },
        fails:
          "should return false when it updates an id that isn't there, and save nothing"
      }
    ]

    it.each(mistakes)(
      'should find one that $name',
      async ({ store, fails }) => {
        expect(
          await failedChecks({ store: { ...postgresOrderStore, ...store } })
        ).toContain(fails)
      }
    )
  })

  // The tutorial has its reader make this mistake, and says which checks find it
  describe('when an update takes any version', () => {
    it('should fail the two checks of versions', async () => {
      const update: typeof postgresOrderStore.update = async (
        ctx,
        { id, status, lines, note },
        { from, to }
      ) => {
        const { rowCount } = await postgresTransaction(ctx).query(
          `update orders set status = $2, lines = $3, note = $4, version = $5
           where id = $1 and $6 = $6::integer`,
          [id, status, JSON.stringify(lines), note, to, from]
        )
        return rowCount === 1
      }
      expect(
        await failedChecks({ store: { ...postgresOrderStore, update } })
      ).toEqual([
        'should return false for a version that is no longer the last, and keep what is there',
        'should let only one of two changes at once through'
      ])
    })
  })

  describe('when the change leaves a field as it was', () => {
    it('should name it, since the store could forget it', async () => {
      const updates = storeChecks<OrderState>({
        store: postgresOrderStore,
        transaction,
        create: states.create,
        change: state => ({ ...state, status: 'paid' })
      }).find(({ name }) => name.startsWith('should load what was updated'))
      await expect(updates!.run()).rejects.toThrow('lines, note')
    })
  })
})
