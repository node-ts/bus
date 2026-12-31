import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { TransactionStatementRefused } from './error'
import { postgresTestTransaction } from './postgres-test-transaction'
import { postgresTransaction } from './postgres-transaction'

describe('postgresTestTransaction', () => {
  describe('when it has a real client', () => {
    const table = `test_transaction_${randomUUID().replaceAll('-', '')}`
    const client = new Client({
      connectionString:
        process.env.POSTGRES_URL ||
        'postgres://postgres:password@localhost:6432/postgres'
    })

    beforeAll(async () => {
      await client.connect()
      await client.query(`create temporary table ${table} (value text)`)
    })

    afterAll(async () => client.end())

    const write = async () => {
      const ctx = { transaction: postgresTestTransaction(client) }
      await postgresTransaction(ctx).query(`insert into ${table} values ('a')`)
      const { rowCount } = await postgresTransaction(ctx).query(
        `select 1 from ${table}`
      )
      return { ctx, rowCount }
    }

    describe('without a transaction', () => {
      let rowCount: number | null

      beforeAll(async () => {
        ;({ rowCount } = await write())
        await client.query(`truncate ${table}`)
      })

      it('should run queries on it', () => {
        expect(rowCount).toEqual(1)
      })
    })

    describe('with a transaction that the test began', () => {
      let rowCount: number | null
      let error: unknown

      beforeAll(async () => {
        await client.query('begin')
        const written = await write()
        rowCount = written.rowCount
        error = await postgresTransaction(written.ctx)
          .query('commit')
          .catch((e: unknown) => e)
        await client.query('rollback')
      })

      it('should run queries in it, and leave ending it to the test', async () => {
        expect(rowCount).toEqual(1)
        expect(error).toBeInstanceOf(TransactionStatementRefused)
        const { rows } = await client.query(`select 1 from ${table}`)
        expect(rows).toEqual([])
      })
    })
  })
})
