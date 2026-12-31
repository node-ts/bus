import {
  Logger,
  OutgoingMessage,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { Pool } from 'mysql2/promise'
import { Mock } from 'typemoq'
import { MysqlPersistence } from './mysql-persistence'
import { createTestPool, mysqlUrl } from './test/mysql-url'

const databaseName = 'bus_parked_tests'
const REFUSED = { name: 'MessageNotSendable', message: 'Too large \0 \ud83d' }

const createMessage = (id: string): OutgoingMessage => ({
  id,
  kind: 'send',
  message: { $name: 'test/parked', $version: 0 },
  attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
  headers: {},
  dueAt: new Date(Date.now() - 1_000)
})

describe('MysqlPersistence', () => {
  let mysql: Pool
  let sut: MysqlPersistence

  beforeAll(async () => {
    mysql = createTestPool()
    await mysql.query(`drop database if exists ${databaseName}`)
    sut = new MysqlPersistence({ connection: { uri: mysqlUrl }, databaseName })
    sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
  })

  afterAll(async () => {
    await sut.dispose()
    await mysql.query(`drop database if exists ${databaseName}`)
    await mysql.end()
  })

  describe('when nothing has been provisioned', () => {
    const table = `MySQL table \`${databaseName}\`.\`bus_outgoing_messages\``

    it.each([
      ['listed', async () => sut.listParkedOutgoingMessages({ limit: 1 })],
      ['replayed', async () => sut.replayParkedOutgoingMessages(['id'])],
      ['removed', async () => sut.removeParkedOutgoingMessages(['id'])]
    ])(
      'should name the missing table when messages are %s',
      async (_, change) => {
        const error = await change().catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error).toMatchObject({ missingResources: [table] })
      }
    )

    it('should have no inbox records to remove', async () => {
      expect(await sut.removeIncomingMessagesBefore(new Date(), 10)).toEqual(0)
    })
  })

  // Waiting could deadlock with statements that lock several rows in another order
  describe('when another transaction has locked some of the rows', () => {
    let recorded: string[]
    let replayed: string[]
    let removed: string[]
    let messages: string[]

    beforeAll(async () => {
      const ids = ['locked', 'record', 'remove', 'replay']
      await sut.provision({ workflows: [], dryRun: false })
      await sut.storeOutgoingMessages(ids.map(createMessage))
      await sut.claimDueOutgoingMessages({
        replies: false,
        limit: 10,
        leaseMs: 60_000,
        maxLeaseMs: 60_000
      })
      const refuse = async (refused: string[]) =>
        sut.recordRefusedOutgoingMessages(
          refused.map(id => ({ id, attempts: 1, error: REFUSED })),
          1
        )
      const whileLocked = async (change: () => Promise<string[]>) => {
        const connection = await mysql.getConnection()
        try {
          await connection.query('start transaction')
          await connection.query(
            `select 1 from ${databaseName}.bus_outgoing_messages
              where id_hash = unhex(sha2('["locked"]', 256)) for update`
          )
          // Waiting for the row would never end, and time out the test
          return await change()
        } finally {
          await connection.query('rollback')
          connection.release()
        }
      }
      recorded = await whileLocked(async () => refuse(['locked', 'record']))
      await refuse(['locked', 'remove', 'replay'])
      const parked = await sut.listParkedOutgoingMessages({ limit: 10 })
      messages = parked.map(({ error }) => error.message)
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

    it('should keep the text of each error', () => {
      expect(messages).toEqual(Array(4).fill(REFUSED.message))
    })
  })
})
