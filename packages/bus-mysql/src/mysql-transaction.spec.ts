import {
  TransactionNotActive,
  TransactionNotActiveReason
} from '@node-ts/bus-core'
import { mysqlTestTransaction } from './mysql-test-transaction'
import { mysqlTransaction } from './mysql-transaction'

describe('mysqlTransaction', () => {
  describe('when the context has no transaction', () => {
    let error: unknown

    beforeAll(() => {
      try {
        mysqlTransaction({})
      } catch (e) {
        error = e
      }
    })

    it('should throw TransactionNotActive naming the accessor and why', () => {
      expect(error).toBeInstanceOf(TransactionNotActive)
      expect(error).toMatchObject({
        operation: 'mysqlTransaction(ctx)',
        persistenceName: 'MysqlPersistence',
        reason: TransactionNotActiveReason.NoTransaction
      })
    })
  })

  describe("when the context has another persistence's transaction", () => {
    let error: unknown

    beforeAll(() => {
      try {
        mysqlTransaction({ transaction: {} })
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
      const transaction = mysqlTestTransaction({
        query: async (...args: unknown[]) => {
          queries.push(args)
          return [[{ id: 1 }], []]
        }
      })
      result = await mysqlTransaction({ transaction }).query(
        'insert into orders (id) values (?)',
        ['1']
      )
    })

    it('should run the query on the fake client', () => {
      expect(queries).toEqual([['insert into orders (id) values (?)', ['1']]])
    })

    it('should return what the fake client returns', () => {
      expect(result).toEqual([[{ id: 1 }], []])
    })

    it('should only give out query and execute', () => {
      const client = mysqlTransaction({
        transaction: mysqlTestTransaction({})
      })
      expect(Object.keys(client)).toEqual(['query', 'execute'])
    })
  })
})
