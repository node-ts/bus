import {
  Logger,
  OutgoingMessage,
  ParkedOutgoingMessage,
  Persistence,
  ProvisioningPlan,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { Pool, PoolClient } from 'pg'
import { Mock } from 'typemoq'
import { OutgoingMessagesTableLocked } from './error'
import { PostgresPersistence } from './postgres-persistence'

jest.setTimeout(30_000)

const connection = {
  connectionString:
    process.env.POSTGRES_URL ||
    'postgres://postgres:password@localhost:6432/postgres'
}

const REFUSED = { name: 'MessageNotSendable', message: 'Too large' }

/**
 * The outgoing messages table as 2.0 provisions it
 */
const tableOf20 = (schemaName: string): string => `
  create schema "${schemaName}";
  create table "${schemaName}"."outgoing_messages" (
    id text not null primary key,
    kind text not null,
    destination text,
    message jsonb not null,
    attributes jsonb not null,
    headers jsonb not null,
    due_at timestamptz not null,
    available_at timestamptz not null,
    attempts integer not null default 0
  );`

const createMessage = (id: string): OutgoingMessage => ({
  id,
  kind: 'send',
  message: { $name: 'test/parked', $version: 0 },
  attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
  headers: {},
  dueAt: new Date(Date.now() - 1_000)
})

describe('PostgresPersistence', () => {
  const schemas = new Set<string>()
  let pool: Pool

  beforeAll(() => {
    pool = new Pool(connection)
  })

  afterAll(async () => {
    for (const schemaName of schemas) {
      await pool.query(`drop schema if exists "${schemaName}" cascade`)
    }
    await pool.end()
  })

  const createSut = async (
    schemaName: string,
    from20 = false
  ): Promise<Required<Persistence>> => {
    schemas.add(schemaName)
    await pool.query(`drop schema if exists "${schemaName}" cascade`)
    if (from20) {
      await pool.query(tableOf20(schemaName))
    }
    const persistence = new PostgresPersistence(
      { connection, schemaName },
      pool
    )
    persistence.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
    return persistence as Persistence as Required<Persistence>
  }

  const claim = async (
    sut: Required<Persistence>
  ): Promise<OutgoingMessage[]> =>
    sut.claimDueOutgoingMessages({
      replies: false,
      limit: 10,
      leaseMs: 60_000,
      maxLeaseMs: 60_000
    })

  const hasColumn = async (schemaName: string): Promise<boolean> => {
    const { rowCount } = await pool.query(
      `select 1 from information_schema.columns
        where table_schema = $1 and table_name = 'outgoing_messages' and column_name = 'failure'`,
      [schemaName]
    )
    return rowCount === 1
  }

  describe('when the outgoing messages table was provisioned by 2.0', () => {
    const schemaName = 'parking_from_2_0'
    let sut: Required<Persistence>
    let errorWithParking: unknown
    let errorWithoutParking: unknown
    let methodErrors: unknown[]
    let hasColumnWithoutParking: boolean
    let claimed: OutgoingMessage[]
    let parked: string[]

    beforeAll(async () => {
      sut = await createSut(schemaName, true)
      await sut.storeOutgoingMessages([createMessage('stored-before')])
      const initialize = async (parking: boolean) =>
        sut
          .initialize({ workflows: [], verifyResources: true, parking })
          .catch((e: unknown) => e)
      await sut.provision({ workflows: [], dryRun: false })
      hasColumnWithoutParking = await hasColumn(schemaName)
      errorWithoutParking = await initialize(false)
      errorWithParking = await initialize(true)
      methodErrors = await Promise.all(
        [
          sut.recordRefusedOutgoingMessages(
            [{ id: 'stored-before', attempts: 1, error: REFUSED }],
            1
          ),
          sut.listParkedOutgoingMessages({ limit: 1 }),
          sut.replayParkedOutgoingMessages(['stored-before']),
          sut.removeParkedOutgoingMessages(['stored-before'])
        ].map(async call => call.catch((e: unknown) => e))
      )
      // Several deploys may provision at once
      await Promise.all(
        [1, 2, 3].map(async () =>
          sut.provision({ workflows: [], dryRun: false, parking: true })
        )
      )
      await sut.initialize({
        workflows: [],
        verifyResources: true,
        parking: true
      })
      claimed = await claim(sut)
      parked = await sut.recordRefusedOutgoingMessages(
        [{ id: 'stored-before', attempts: 1, error: REFUSED }],
        1
      )
    })

    it('should leave the table as it is for a bus that does not park messages', () => {
      expect(hasColumnWithoutParking).toEqual(false)
      expect(errorWithoutParking).toBeUndefined()
    })

    it('should fail at startup for a bus that does, naming the column and how to add it', () => {
      expect(errorWithParking).toBeInstanceOf(ResourcesNotProvisioned)
      expect(errorWithParking).toMatchObject({
        missingResources: [
          `Postgres column "failure" of "${schemaName}"."outgoing_messages", which \`bus provision\` adds for a bus configured with withDelayedDelivery({ parkAfterRefusals })`
        ]
      })
    })

    it('should say the same when parked messages are recorded, listed, replayed or removed', () => {
      expect(methodErrors).toEqual(
        Array.from({ length: 4 }, () => errorWithParking)
      )
      methodErrors.forEach(error =>
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      )
    })

    it('should add the column once provisioned with parking, and keep what is stored', () => {
      expect(claimed.map(({ id }) => id)).toEqual(['stored-before'])
      expect(parked).toEqual(['stored-before'])
    })
  })

  describe('when the column is missing, and the role does not own the table', () => {
    const schemaName = 'parking_not_owner'
    const role = 'parking_deployer'
    let error: unknown

    const dropRole = async () => {
      await pool.query(
        `do $$ begin
          if exists (select 1 from pg_roles where rolname = '${role}') then
            drop owned by ${role};
            drop role ${role};
          end if;
        end $$;`
      )
    }

    beforeAll(async () => {
      await dropRole()
      const sut = await createSut(schemaName, true)
      await sut.provision({ workflows: [], dryRun: false })
      const url = new URL(connection.connectionString)
      await pool.query(`
        create role ${role} login password 'password';
        grant create on database ${url.pathname.slice(1)} to ${role};
        grant usage, create on schema "${schemaName}" to ${role};
      `)
      url.username = role
      url.password = 'password'
      const deployer: Persistence = new PostgresPersistence({
        connection: { connectionString: url.href },
        schemaName
      })
      deployer.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      error = await deployer.provision!({
        workflows: [],
        dryRun: false,
        parking: true
      }).catch((e: unknown) => e)
      await deployer.dispose!({ signal: new AbortController().signal })
    })

    afterAll(dropRole)

    it('should name the column, and say who can add it', () => {
      expect(error).toMatchObject({
        code: '42501',
        message: expect.stringContaining(
          `can't add the column "failure" to "${schemaName}"."outgoing_messages"`
        ),
        help: expect.stringContaining('owner')
      })
    })
  })

  describe('when nothing has been provisioned', () => {
    let error: unknown

    beforeAll(async () => {
      const sut = await createSut('parking_unprovisioned')
      error = await sut
        .listParkedOutgoingMessages({ limit: 1 })
        .catch((e: unknown) => e)
    })

    it('should name the missing table when listing', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        missingResources: [
          'Postgres table "parking_unprovisioned"."outgoing_messages"'
        ]
      })
    })
  })

  describe('when planning to provision', () => {
    let plans: ProvisioningPlan[]

    beforeAll(async () => {
      const sut = await createSut('parking_planned')
      plans = [
        await sut.provision({ workflows: [], dryRun: true, parking: true }),
        await sut.provision({ workflows: [], dryRun: true })
      ]
    })

    it('should only list the column for a bus that parks messages', () => {
      const columns = plans.map(({ resources }) =>
        resources.filter(({ type }) => type === 'postgres-column')
      )
      expect(columns).toEqual([
        [
          {
            type: 'postgres-column',
            name: '"parking_planned"."outgoing_messages"."failure"',
            properties: { table: '"parking_planned"."outgoing_messages"' }
          }
        ],
        []
      ])
    })
  })

  describe('when a transaction that uses the table is open', () => {
    const schemaName = 'parking_locked'
    let sut: Required<Persistence>
    let transaction: PoolClient
    let error: unknown
    let longestStoreMs: number
    let hasColumnAfterFailure: boolean
    let hasColumnAfterRetry: boolean
    let provisionedAgainInMs: number
    let lockTimeouts: string[]

    beforeAll(async () => {
      sut = await createSut(schemaName, true)
      transaction = await pool.connect()
      const useTable = async (id: string) => {
        await transaction.query('begin')
        await transaction.query(
          `insert into "${schemaName}"."outgoing_messages"
            values ($1, 'send', null, '{}', '{}', '{}', now(), now(), 0)`,
          [id]
        )
      }
      const provision = async () =>
        sut.provision({ workflows: [], dryRun: false, parking: true })

      await sut.provision({ workflows: [], dryRun: false })
      await useTable('first')
      let isProvisioning = true
      const provisioning = provision()
        .catch((e: unknown) => {
          error = e
        })
        .finally(() => {
          isProvisioning = false
        })
      longestStoreMs = 0
      for (let i = 0; isProvisioning; i++) {
        const startedAt = Date.now()
        await sut.storeOutgoingMessages([createMessage(`meanwhile-${i}`)])
        longestStoreMs = Math.max(longestStoreMs, Date.now() - startedAt)
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await provisioning
      hasColumnAfterFailure = await hasColumn(schemaName)

      const retried = provision()
      await new Promise(resolve => setTimeout(resolve, 500))
      await transaction.query('commit')
      await retried
      hasColumnAfterRetry = await hasColumn(schemaName)

      await useTable('second')
      const startedAt = Date.now()
      await provision()
      provisionedAgainInMs = Date.now() - startedAt
      await transaction.query('rollback')
      transaction.release()
      const settings = await Promise.all(
        [1, 2, 3].map(async () => pool.query('show lock_timeout'))
      )
      lockTimeouts = settings.map(
        ({ rows }) => (rows as { lock_timeout: string }[])[0].lock_timeout
      )
    })

    it('should give up, naming the table and what to do', () => {
      expect(error).toBeInstanceOf(OutgoingMessagesTableLocked)
      expect(error).toMatchObject({
        message: expect.stringContaining(`"${schemaName}"."outgoing_messages"`),
        help: expect.stringContaining('provision again')
      })
      expect(hasColumnAfterFailure).toEqual(false)
    })

    it('should not hold up other messages for much longer than one try', () => {
      expect(longestStoreMs).toBeLessThan(3_000)
    })

    it('should add the column if the transaction ends in time', () => {
      expect(hasColumnAfterRetry).toEqual(true)
    })

    it('should not wait for the transaction once the column is there', () => {
      expect(provisionedAgainInMs).toBeLessThan(1_000)
    })

    it('should leave the lock timeout of the connections as it was', () => {
      expect(new Set(lockTimeouts)).toEqual(new Set(['0']))
    })
  })

  // Waiting could deadlock with statements that lock several rows in another order, as 2.0's do
  describe('when another transaction has locked some of the rows', () => {
    let recorded: string[]
    let replayed: string[]
    let removed: string[]

    beforeAll(async () => {
      const schemaName = 'parking_locked'
      const ids = ['locked', 'record', 'remove', 'replay']
      const sut = await createSut(schemaName)
      await sut.provision({ workflows: [], dryRun: false })
      await sut.storeOutgoingMessages(ids.map(createMessage))
      await claim(sut)

      const refuse = async (refused: string[]) =>
        sut.recordRefusedOutgoingMessages(
          refused.map(id => ({ id, attempts: 1, error: REFUSED })),
          1
        )
      const whileLocked = async (
        change: () => Promise<string[]>
      ): Promise<string[]> => {
        const client = await pool.connect()
        try {
          await client.query('begin')
          await client.query(
            `select 1 from "${schemaName}"."outgoing_messages" where id = 'locked' for update`
          )
          // Waiting for the row would never end, and time out the test
          return await change()
        } finally {
          await client.query('rollback')
          client.release()
        }
      }

      recorded = await whileLocked(async () => refuse(['locked', 'record']))
      await refuse(['locked', 'remove', 'replay'])
      replayed = await whileLocked(async () =>
        sut.replayParkedOutgoingMessages(['locked', 'replay'])
      )
      removed = await whileLocked(async () =>
        sut.removeParkedOutgoingMessages(['locked', 'remove'])
      )
    })

    it('should skip those, and change the others', () => {
      expect(recorded).toEqual(['record'])
      expect(replayed).toEqual(['replay'])
      expect(removed).toEqual(['remove'])
    })
  })

  describe('when a message is refused with an error Postgres can not store', () => {
    let listed: ParkedOutgoingMessage[]

    beforeAll(async () => {
      const sut = await createSut('parking_unstorable')
      await sut.provision({ workflows: [], dryRun: false })
      await sut.storeOutgoingMessages([createMessage('unstorable')])
      await claim(sut)
      await sut.recordRefusedOutgoingMessages(
        [
          {
            id: 'unstorable',
            attempts: 1,
            error: { name: 'Bad\0Name', message: 'Half of \ud83d…' }
          }
        ],
        1
      )
      listed = await sut.listParkedOutgoingMessages({ limit: 1 })
    })

    it('should park it, with what can not be stored replaced', () => {
      expect(listed).toMatchObject([
        {
          id: 'unstorable',
          error: { name: 'Bad\uFFFDName', message: 'Half of \uFFFD…' }
        }
      ])
    })
  })
})
