import {
  Logger,
  TransactionRollbackReason,
  TransactionRolledBack,
  WorkflowStatus
} from '@node-ts/bus-core'
import { inboxTests, outboxTests } from '@node-ts/bus-test'
import { MongoClient } from 'mongodb'
import { MongoClient as MongoClientOf7 } from 'mongodb-7'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
import { TestWorkflowState } from '../test'
import { MongodbPersistence } from './mongodb-persistence'

const connection =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'

const outboxDatabaseName = 'driver_copies_outbox'
const inboxDatabaseName = 'driver_copies_inbox'
const commitDatabaseName = 'driver_copies_commit'

/**
 * A persistence given a client from another copy of the driver than its own, as an application has when its version
 * differs. TypeScript refuses the client, but JavaScript doesn't.
 */
const persistenceWithOtherCopy = (databaseName: string): MongodbPersistence =>
  new MongodbPersistence(
    { connection, databaseName },
    new MongoClientOf7(connection) as unknown as MongoClient
  )

describe('MongodbPersistence', () => {
  describe('when its client is from another copy of the driver', () => {
    afterAll(async () => {
      const client = new MongoClient(connection)
      await client.db(outboxDatabaseName).dropDatabase()
      await client.db(inboxDatabaseName).dropDatabase()
      await client.db(commitDatabaseName).dropDatabase()
      await client.close()
    })

    outboxTests(persistenceWithOtherCopy(outboxDatabaseName))

    inboxTests(persistenceWithOtherCopy(inboxDatabaseName))

    describe('and MongoDB aborted a transaction before it is committed', () => {
      const sut = persistenceWithOtherCopy(commitDatabaseName)
      let error: unknown

      beforeAll(async () => {
        sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
        await sut.provision({ workflows: [], dryRun: false })
        await sut.initialize({ workflows: [], verifyResources: false })
        const workflowState = Object.assign(new TestWorkflowState(), {
          $workflowId: randomUUID(),
          $status: WorkflowStatus.Running,
          $version: 0,
          property1: randomUUID()
        })
        await sut.saveWorkflowState(workflowState)
        const read = { ...workflowState, $version: 1 }
        const first = await sut.beginTransaction()
        const second = await sut.beginTransaction()
        await first.saveWorkflowState(read)
        // The conflict aborts the second transaction
        await second.saveWorkflowState(read).catch(() => undefined)
        await first.commit()
        error = await second.commit().catch((e: unknown) => e)
      })

      afterAll(async () => sut.dispose())

      it('should throw TransactionRolledBack, saying the database aborted it', () => {
        expect(error).toBeInstanceOf(TransactionRolledBack)
        expect(error).toMatchObject({
          reason: TransactionRollbackReason.AbortedByDatabase
        })
      })
    })
  })
})
