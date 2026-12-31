import { runUntilKilled } from '@node-ts/bus-test'
import { join } from 'node:path'
import { Pool } from 'pg'
import { POSTGRES_URL } from './test'

jest.setTimeout(150_000)

const schemaName = 'ddd_killed_tests'

describe('defineRepository', () => {
  let pool: Pool

  const run = async (
    killedAt: string,
    onMessage?: (message: unknown) => void
  ): Promise<number | NodeJS.Signals> =>
    runUntilKilled(
      join(__dirname, 'test/killed-service.mts'),
      { POSTGRES_URL, SCHEMA_NAME: schemaName, KILLED_AT: killedAt },
      (_child, message) => onMessage?.(message)
    )

  const savedOrder = async (): Promise<unknown> => {
    const { rows } = await pool.query<object>(
      'select status, version from orders'
    )
    return rows[0]
  }

  beforeAll(() => {
    pool = new Pool({
      connectionString: POSTGRES_URL,
      options: `-c search_path=${schemaName}`
    })
  })

  afterAll(async () => {
    await pool.query(`drop schema if exists ${schemaName} cascade`)
    await pool.end()
  })

  describe.each([
    {
      killedAt: 'between-save-and-publish',
      left: { status: 'awaiting-payment', version: 1 }
    },
    {
      killedAt: 'between-commit-and-send',
      left: { status: 'paid', version: 2 }
    }
  ])('when the process is killed $killedAt', ({ killedAt, left }) => {
    let signal: number | NodeJS.Signals
    let leftBehind: unknown
    let numPaid: unknown

    beforeAll(async () => {
      await pool.query(`
        drop schema if exists ${schemaName} cascade;
        create schema ${schemaName};
        create table orders (id text primary key, status text not null, version integer not null);
        insert into orders values ('order-1', 'awaiting-payment', 1);
      `)
      signal = await run(killedAt)
      leftBehind = await savedOrder()
      await run('', message => {
        numPaid = message
      })
    })

    it('should leave an order that says whether its event will follow', () => {
      expect(signal).toEqual('SIGKILL')
      expect(leftBehind).toEqual(left)
    })

    it('should have the order paid once by the next process', async () => {
      expect(await savedOrder()).toEqual({ status: 'paid', version: 2 })
    })

    it('should publish the event once', () => {
      expect(numPaid).toEqual(1)
    })
  })
})
