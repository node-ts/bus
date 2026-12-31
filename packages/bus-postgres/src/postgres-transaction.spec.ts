import {
  TransactionNotActive,
  TransactionNotActiveReason
} from '@node-ts/bus-core'
import { TransactionStatementRefused } from './error'
import { postgresTestTransaction } from './postgres-test-transaction'
import { postgresTransaction } from './postgres-transaction'

describe('postgresTransaction', () => {
  describe('when the context has no transaction', () => {
    let error: unknown

    beforeAll(() => {
      try {
        postgresTransaction({})
      } catch (e) {
        error = e
      }
    })

    it('should throw TransactionNotActive naming the accessor and why', () => {
      expect(error).toBeInstanceOf(TransactionNotActive)
      expect(error).toMatchObject({
        operation: 'postgresTransaction(ctx)',
        persistenceName: 'PostgresPersistence',
        reason: TransactionNotActiveReason.NoTransaction
      })
    })
  })

  describe("when the context has another persistence's transaction", () => {
    let error: unknown

    beforeAll(() => {
      try {
        postgresTransaction({ transaction: {} })
      } catch (e) {
        error = e
      }
    })

    it('should throw TransactionNotActive saying so', () => {
      expect(error).toBeInstanceOf(TransactionNotActive)
      expect(error).toMatchObject({
        reason: TransactionNotActiveReason.OtherPersistence
      })
    })
  })

  describe('when the context has a test transaction', () => {
    const queries: unknown[][] = []
    let result: unknown

    beforeAll(async () => {
      const transaction = postgresTestTransaction({
        query: async (...args: unknown[]) => {
          queries.push(args)
          return { rows: [{ id: 1 }] }
        }
      })
      result = await postgresTransaction({ transaction }).query(
        'insert into orders (id) values ($1)',
        ['1']
      )
    })

    it('should run the query on the fake client', () => {
      expect(queries).toEqual([['insert into orders (id) values ($1)', ['1']]])
    })

    it('should return what the fake client returns', () => {
      expect(result).toEqual({ rows: [{ id: 1 }] })
    })

    describe('and a handler commits it', () => {
      let error: unknown

      beforeAll(async () => {
        const transaction = postgresTestTransaction({
          query: async (...args: unknown[]) => queries.push(args)
        })
        error = await postgresTransaction({ transaction })
          .query('commit')
          .catch((e: unknown) => e)
      })

      it('should refuse it, as the bus does', () => {
        expect(error).toBeInstanceOf(TransactionStatementRefused)
        expect(error).toMatchObject({ statement: 'commit' })
        expect(queries).toHaveLength(1)
      })
    })

    describe('and a statement that may commit it fails', () => {
      const sent: unknown[][] = []

      beforeAll(async () => {
        const transaction = postgresTestTransaction({
          query: async (...args: unknown[]) => {
            sent.push(args)
            throw new Error('Failed')
          }
        })
        await postgresTransaction({ transaction })
          .query("select '\\'; commit")
          .catch(() => undefined)
      })

      it('should send the fake client nothing of its own', () => {
        expect(sent).toEqual([["select '\\'; commit"]])
      })
    })
  })
})
