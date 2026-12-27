import {
  CoreDependencies,
  Logger,
  MessageWorkflowMapping,
  ProvisioningPlan,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { EventEmitter } from 'node:events'
import { Pool, PoolClient, PoolConfig } from 'pg'
import { IMock, It, Mock, Times } from 'typemoq'
import { TestWorkflowState } from '../test'
import { InvalidSchemaName } from './error'
import { PostgresPersistence } from './postgres-persistence'

const coreDependencies = {
  loggerFactory: () => Mock.ofType<Logger>().object
} as unknown as CoreDependencies

const testWorkflow = {
  workflowStateType: TestWorkflowState,
  messageWorkflowMappings: [
    {
      lookup: () => undefined,
      mapsTo: 'property1'
    } as unknown as MessageWorkflowMapping
  ]
}

describe('PostgresPersistence', () => {
  let sut: PostgresPersistence
  let pool: IMock<Pool>

  describe('when provisioning', () => {
    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'Bus-Workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      await sut.provision({ workflows: [], dryRun: false })
    })

    it('should not check out a pool client', () => {
      pool.verify(p => p.connect(It.isAny()), Times.never())
    })

    it('should create the schema with a quoted name', () => {
      pool.verify(
        p => p.query('create schema if not exists "Bus-Workflows";'),
        Times.once()
      )
    })
  })

  describe('when a dry run is provisioned', () => {
    let plan: ProvisioningPlan

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      plan = await sut.provision({ workflows: [testWorkflow], dryRun: true })
    })

    it('should not query postgres', () => {
      pool.verify(p => p.query(It.isAny()), Times.never())
    })

    it('should plan the schema, tables and indexes', () => {
      expect(plan.resources.map(({ type, name }) => `${type} ${name}`)).toEqual(
        [
          'postgres-schema workflows',
          'postgres-table "workflows"."outgoing_messages"',
          'postgres-index outgoing_messages_available_at_idx',
          'postgres-index outgoing_messages_replies_available_at_idx',
          'postgres-table "workflows"."inbox"',
          'postgres-index inbox_processed_at_idx',
          'postgres-table "workflows"."testworkflowstate"',
          'postgres-index workflows_testworkflowstate_id_version_idx',
          'postgres-index workflows_testworkflowstate_property1_idx'
        ]
      )
    })

    it('should plan an index for each kind of message it claims', () => {
      const predicates = plan.resources
        .filter(({ name }) => name.startsWith('outgoing_messages_'))
        .map(({ properties }) => properties)
      expect(predicates).toEqual([
        {
          table: '"workflows"."outgoing_messages"',
          keys: 'available_at',
          predicate: "kind <> 'reply'"
        },
        {
          table: '"workflows"."outgoing_messages"',
          keys: 'available_at',
          predicate: "kind = 'reply'"
        }
      ])
    })

    it('should plan the inbox index on when each record was made', () => {
      expect(
        plan.resources.find(({ name }) => name === 'inbox_processed_at_idx')
      ).toMatchObject({
        properties: { table: '"workflows"."inbox"', keys: 'processed_at' }
      })
    })

    it('should return the grants it needs at runtime', () => {
      expect(plan.runtimePermissions).toEqual({
        format: 'sql',
        document: [
          'GRANT USAGE ON SCHEMA "workflows" TO <runtime_role>;',
          'GRANT SELECT, INSERT, UPDATE, DELETE ON "workflows"."outgoing_messages" TO <runtime_role>;',
          'GRANT SELECT, INSERT, DELETE ON "workflows"."inbox" TO <runtime_role>;',
          'GRANT SELECT, INSERT, UPDATE ON "workflows"."testworkflowstate" TO <runtime_role>;'
        ]
      })
    })
  })

  describe('when initializing with an empty schema name', () => {
    let error: unknown

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      sut = new PostgresPersistence(
        { connection: {}, schemaName: '' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut
        .initialize({ workflows: [], verifyResources: true })
        .catch(e => e)
    })

    it('should throw InvalidSchemaName', () => {
      expect(error).toBeInstanceOf(InvalidSchemaName)
    })

    it('should not query postgres', () => {
      pool.verify(p => p.query(It.isAny()), Times.never())
    })
  })

  describe('when initializing and the schema does not exist', () => {
    let error: unknown

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      pool
        .setup(async p => p.query(It.isAny(), It.isAny()))
        .returns(async () => ({ rowCount: 0, rows: [] }) as any)
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut
        .initialize({ workflows: [testWorkflow], verifyResources: true })
        .catch((e: unknown) => e)
    })

    it('should throw ResourcesNotProvisioned naming the schema', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        adapterName: 'PostgresPersistence',
        missingResources: ['Postgres schema "workflows"']
      })
    })

    it('should create nothing', () => {
      pool.verify(p => p.query(It.isAny()), Times.never())
    })
  })

  describe('when initializing and a workflow table does not exist', () => {
    let error: unknown

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      pool
        .setup(async p => p.query(It.isAny(), It.isAny()))
        .returns(async (sql: string, [names]: string[][]) =>
          sql.includes('pg_namespace')
            ? ({ rowCount: 1, rows: [{}] } as any)
            : ({
                rows: names
                  .filter(name => !name.includes('testworkflowstate"'))
                  .map(name => ({ name }))
              } as any)
        )
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut
        .initialize({ workflows: [testWorkflow], verifyResources: true })
        .catch((e: unknown) => e)
    })

    it('should throw ResourcesNotProvisioned naming the table', () => {
      expect(error).toMatchObject({
        missingResources: ['Postgres table "workflows"."testworkflowstate"']
      })
    })
  })

  describe('when initializing and the inbox table does not exist', () => {
    let error: unknown

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      pool
        .setup(async p => p.query(It.isAny(), It.isAny()))
        .returns(async (sql: string, [names]: string[][]) =>
          sql.includes('pg_namespace')
            ? ({ rowCount: 1, rows: [{}] } as any)
            : ({
                rows: names
                  .filter(name => !name.includes('inbox'))
                  .map(name => ({ name }))
              } as any)
        )
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut
        .initialize({ workflows: [], verifyResources: true })
        .catch((e: unknown) => e)
    })

    it('should throw ResourcesNotProvisioned naming the inbox table and index', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        missingResources: [
          'Postgres table "workflows"."inbox"',
          'Postgres index "workflows"."inbox_processed_at_idx"'
        ]
      })
    })
  })

  describe('when old inbox records are removed and the inbox table does not exist', () => {
    let removed: number

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      pool
        .setup(async p => p.query(It.isAny(), It.isAny()))
        .returns(async () =>
          Promise.reject(
            Object.assign(new Error('relation "inbox" does not exist'), {
              code: '42P01'
            })
          )
        )
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      removed = await sut.removeIncomingMessagesBefore(new Date(), 1_000)
    })

    it('should remove nothing, rather than fail', () => {
      expect(removed).toEqual(0)
    })
  })

  describe('when initializing without verifying resources', () => {
    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      await sut.initialize({
        workflows: [testWorkflow],
        verifyResources: false
      })
    })

    it('should not query postgres', () => {
      pool.verify(p => p.query(It.isAny()), Times.never())
      pool.verify(p => p.query(It.isAny(), It.isAny()), Times.never())
    })
  })

  describe('when provisioning a workflow that another process creates at the same time', () => {
    let error: unknown

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      pool
        .setup(async p => p.query(It.isAny()))
        .returns(async () =>
          Promise.reject(
            Object.assign(new Error('duplicate key value'), { code: '23505' })
          )
        )
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut
        .provision({ workflows: [testWorkflow], dryRun: false })
        .then(() => undefined)
        .catch((e: unknown) => e)
    })

    it('should treat the duplicate object as created', () => {
      expect(error).toBeUndefined()
    })
  })

  describe('when provisioning a workflow fails for another reason', () => {
    const queryError = Object.assign(new Error('permission denied'), {
      code: '42501'
    })
    let error: unknown

    beforeAll(async () => {
      pool = Mock.ofType<Pool>()
      pool
        .setup(async p => p.query(It.isAny()))
        .returns(async () => Promise.reject(queryError))
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut
        .provision({ workflows: [testWorkflow], dryRun: false })
        .catch((e: unknown) => e)
    })

    it('should throw the error', () => {
      expect(error).toBe(queryError)
    })
  })

  describe('when a transaction fails to begin', () => {
    const beginError = new Error('Connection refused')
    let client: IMock<PoolClient>
    let error: unknown

    beforeAll(async () => {
      client = Mock.ofType<PoolClient>()
      // Otherwise the mock looks like a promise, and awaiting it never settles
      client
        .setup(c => (c as unknown as { then: unknown }).then)
        .returns(() => undefined)
      client
        .setup(async c => c.query('begin isolation level read committed'))
        .returns(async () => Promise.reject(beginError))
      pool = Mock.ofType<Pool>()
      pool
        .setup(p => p.connect(It.isAny()))
        .callback((callback: (error: undefined, client: PoolClient) => void) =>
          callback(undefined, client.object)
        )
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'workflows' },
        pool.object
      )
      sut.prepare(coreDependencies)
      error = await sut.beginTransaction().catch((e: unknown) => e)
    })

    it('should throw the error', () => {
      expect(error).toBe(beginError)
    })

    it('should destroy the client rather than return it to the pool', () => {
      client.verify(c => c.release(beginError), Times.once())
    })
  })

  describe('when a pool it made emits an error', () => {
    let logger: IMock<Logger>
    let madePool: Pool

    beforeAll(() => {
      logger = Mock.ofType<Logger>()
      sut = new PostgresPersistence({ connection: {}, schemaName: 'bus' })
      madePool = (sut as any).postgres
    })

    it('should not throw before the persistence is prepared', () => {
      expect(() =>
        madePool.emit('error', new Error('lost'), {} as PoolClient)
      ).not.toThrow()
    })

    describe('and the persistence has been disposed', () => {
      beforeAll(async () => {
        sut.prepare({
          loggerFactory: () => logger.object
        } as unknown as CoreDependencies)
        await sut.dispose()
        // As pg-pool does, it carries the client, which holds the connection settings
        const error = Object.assign(new Error('lost'), {
          client: { host: 'db' }
        })
        madePool.emit('error', error, {} as PoolClient)
      })

      it('should log a warning without the client', () => {
        logger.verify(
          l =>
            l.warn(
              It.isAnyString(),
              It.is<{ error: object }>(
                ({ error }) => !('client' in error) && 'message' in error
              )
            ),
          Times.once()
        )
      })
    })
  })

  describe('when a transaction ends', () => {
    let client: EventEmitter
    let listenersDuring: number

    beforeAll(async () => {
      client = Object.assign(new EventEmitter(), {
        query: async () => ({ command: 'COMMIT' }),
        release: () => undefined
      })
      sut = new PostgresPersistence({ connection: {}, schemaName: 'bus' }, {
        connect: (callback: (error: undefined, client: unknown) => void) =>
          callback(undefined, client)
      } as unknown as Pool)
      sut.prepare(coreDependencies)
      const transaction = await sut.beginTransaction()
      listenersDuring = client.listenerCount('error')
      await transaction.commit()
    })

    it('should only listen for errors of its client while it holds it', () => {
      expect(listenersDuring).toEqual(1)
      expect(client.listenerCount('error')).toEqual(0)
    })
  })

  describe('when the connection is lost as the pool hands its client over', () => {
    let logger: IMock<Logger>
    let thrown: unknown

    beforeAll(async () => {
      logger = Mock.ofType<Logger>()
      class FakeClient extends EventEmitter {
        connect(callback: () => void) {
          process.nextTick(callback)
        }
        async query() {
          return { command: 'COMMIT' }
        }
        end(callback?: () => void) {
          callback?.()
        }
      }
      const fakePool = new Pool({ Client: FakeClient } as unknown as PoolConfig)
      // As when one read holds both the server's ready message and its error, so the error is emitted before
      // anything awaiting the pool runs again
      fakePool.on('acquire', client =>
        queueMicrotask(() => {
          const emitter = client as unknown as EventEmitter
          try {
            emitter.emit('error', new Error('terminating connection'))
            emitter.emit('error', new Error('Connection terminated'))
          } catch (error) {
            thrown = error
          }
        })
      )
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'bus' },
        fakePool
      )
      sut.prepare({
        loggerFactory: () => logger.object
      } as unknown as CoreDependencies)
      const transaction = await sut.beginTransaction()
      await transaction.rollback()
    })

    it('should already be listening for the error', () => {
      expect(thrown).toBeUndefined()
    })

    it('should warn once for the client', () => {
      logger.verify(l => l.warn(It.isAnyString(), It.isAny()), Times.once())
    })
  })

  describe('when it is given a pool', () => {
    let givenPool: Pool

    beforeAll(() => {
      givenPool = new Pool()
      sut = new PostgresPersistence(
        { connection: {}, schemaName: 'bus' },
        givenPool
      )
    })

    it('should not listen for its errors', () => {
      expect(givenPool.listenerCount('error')).toEqual(0)
    })
  })
})
