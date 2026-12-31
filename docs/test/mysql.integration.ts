import {
  Bus,
  BusInstance,
  deadLetter,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import {
  MysqlPersistence,
  TransactionStatementRefused
} from '@node-ts/bus-mysql'
import { createPool, Pool, RowDataPacket } from 'mysql2/promise'
import { Mock } from 'typemoq'
import { messageTypes } from '../snippets/message-types.generated.js'
import { ItemShipped, ShipItem } from '../snippets/messages/index.js'
import * as mysql from '../snippets/mysql-outbox.js'
import * as drizzle from '../snippets/orms/drizzle-mysql.js'

jest.setTimeout(20_000)

const mysqlUrl =
  process.env.MYSQL_URL ||
  'mysql://root:password@localhost:3316?allowPublicKeyRetrieval=true'
// The snippets' tables are in the database of the connection
const shopUrl = new URL(mysqlUrl)
shopUrl.pathname = '/docs_shop'
const databaseName = 'docs_mysql'

describe('the MySQL page', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = createPool(mysqlUrl)
    await pool.query(`drop database if exists ${databaseName}`)
    await pool.query('drop database if exists docs_shop')
    await pool.query('create database docs_shop')
    await pool.query(
      'create table docs_shop.shipments (item_id varchar(64) primary key, customer_id varchar(64) not null)'
    )
  })

  afterAll(async () => {
    await pool.query(`drop database if exists ${databaseName}`)
    await pool.query('drop database if exists docs_shop')
    await pool.end()
  })

  const findShipments = async () => {
    const [rows] = await pool.query<RowDataPacket[]>(
      'select item_id, customer_id from docs_shop.shipments'
    )
    return rows
  }

  describe.each([
    { name: 'mysqlTransaction(ctx)', handler: mysql.shipItemHandler },
    { name: 'Drizzle', handler: drizzle.shipItemHandler }
  ])('when a handler writes with $name', ({ handler }) => {
    let bus: BusInstance
    let queue: InMemoryQueue
    let published: string[]
    let ownTransactionError: unknown

    beforeAll(async () => {
      await pool.query('delete from docs_shop.shipments')
      published = []
      queue = new InMemoryQueue({ receiveTimeoutMs: 100 })
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(queue)
        .withPersistence(
          new MysqlPersistence({
            connection: { uri: shopUrl.href },
            databaseName
          })
        )
        .withOutbox()
        .withRecoverability(() => deadLetter())
        .withHandler(
          handler,
          handlerFor(ShipItem, async ({ itemId }, _attributes, ctx) => {
            if (itemId === 'refused') {
              ownTransactionError = await drizzle
                .transactionDb(ctx)
                .transaction(async tx => {
                  await tx
                    .insert(drizzle.shipments)
                    .values({ itemId: 'own', customerId: 'customer-1' })
                })
                .catch((error: unknown) => error)
            }
            if (itemId !== 'kept') {
              throw new Error('Handler failed')
            }
          }),
          handlerFor(ItemShipped, ({ itemId }) => {
            published.push(itemId)
          })
        )
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.start()
      for (const itemId of ['kept', 'failed', 'refused']) {
        await bus.send(ShipItem({ itemId, customerId: 'customer-1' }))
      }
      await queue.idle()
    })

    afterAll(async () => bus.dispose())

    it('should keep what it wrote, with its event, unless a handler fails', async () => {
      expect(await findShipments()).toEqual([
        { item_id: 'kept', customer_id: 'customer-1' }
      ])
      expect(published).toEqual(['kept'])
    })

    it("should refuse the library's own transaction", () => {
      expect(
        [ownTransactionError, (ownTransactionError as Error).cause].some(
          error => error instanceof TransactionStatementRefused
        )
      ).toEqual(true)
    })
  })
})
