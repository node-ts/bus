import { Bus, BusInstance, Logger } from '@node-ts/bus-core'
import { Socket } from 'node:net'
import { Pool, PoolConfig } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'keep_alive_tests'

/**
 * What a connection's socket was told about TCP keepalive: its delay in milliseconds, or `off` if it was told nothing
 */
type KeepAlive = number | 'off'

/**
 * Connection settings that record the keepalive of each connection made with them. Whether keepalive then ends a query
 * can't be tested here: the kernel answers it for a server that's only frozen, so the server's host has to go away.
 */
const recordKeepAlive = (settings: PoolConfig = {}) => {
  const keepAlives: KeepAlive[] = []
  const connection: PoolConfig = {
    connectionString,
    ...settings,
    stream: () => {
      const socket = new Socket()
      const index = keepAlives.push('off') - 1
      const setKeepAlive = socket.setKeepAlive.bind(socket)
      const record = (enable: boolean, delay: number) => {
        keepAlives[index] = enable ? delay : 'off'
        return setKeepAlive(enable, delay)
      }
      socket.setKeepAlive = record as Socket['setKeepAlive']
      return socket
    }
  }
  return { keepAlives, connection }
}

const silentLogger = () => Mock.ofType<Logger>().object

afterAll(async () => {
  const postgres = new Pool({ connectionString })
  await postgres.query(`drop schema if exists "${schemaName}" cascade;`)
  await postgres.end()
})

describe('PostgresTransport', () => {
  let bus: BusInstance

  /**
   * Starts a bus, which uses a connection of its pool and one that listens
   */
  const startBus = async (connection: PoolConfig, pool?: Pool) => {
    bus = Bus.configure()
      .withLogger(silentLogger)
      .withTransport(
        new PostgresTransport(
          { queueName: 'keep-alive', schemaName, connection },
          pool
        )
      )
      .withAutoProvision()
      .build()
    await bus.initialize()
    await bus.start()
  }

  afterEach(async () => bus.dispose())

  describe('when its connection has no keepalive settings', () => {
    const { connection, keepAlives } = recordKeepAlive({ max: 1 })

    beforeAll(async () => startBus(connection))

    it('should turn keepalive on for its pool and the connection that listens', () => {
      expect(keepAlives).toEqual([10_000, 10_000])
    })
  })

  describe('when its connection has a keepalive delay', () => {
    const { connection, keepAlives } = recordKeepAlive({
      max: 1,
      keepAlive: true,
      keepAliveInitialDelayMillis: 60_000
    })

    beforeAll(async () => startBus(connection))

    it('should keep it', () => {
      expect(keepAlives).toEqual([60_000, 60_000])
    })
  })

  describe('when its connection turns keepalive off', () => {
    const { connection, keepAlives } = recordKeepAlive({
      max: 1,
      keepAlive: false
    })

    beforeAll(async () => startBus(connection))

    it('should leave it off', () => {
      expect(keepAlives).toEqual(['off', 'off'])
    })
  })

  describe('when it is given a pool without keepalive settings', () => {
    const { connection, keepAlives } = recordKeepAlive({ max: 1 })
    let pool: Pool

    beforeAll(async () => {
      pool = new Pool(connection)
      await startBus({}, pool)
    })

    afterAll(async () => pool.end())

    it('should only turn keepalive on for the connection that listens', () => {
      expect(keepAlives).toEqual(['off', 10_000])
    })
  })
})

describe('PostgresPersistence', () => {
  let sut: PostgresPersistence

  const connect = async (connection: PoolConfig) => {
    sut = new PostgresPersistence({ schemaName, connection })
    sut.prepare({ loggerFactory: silentLogger })
    const transaction = await sut.beginTransaction()
    await transaction.rollback()
  }

  afterEach(async () => sut.dispose({ signal: new AbortController().signal }))

  describe('when its connection has no keepalive settings', () => {
    const { connection, keepAlives } = recordKeepAlive()

    beforeAll(async () => connect(connection))

    it('should turn keepalive on', () => {
      expect(keepAlives).toEqual([10_000])
    })
  })

  describe('when its connection turns keepalive off', () => {
    const { connection, keepAlives } = recordKeepAlive({ keepAlive: false })

    beforeAll(async () => connect(connection))

    it('should leave it off', () => {
      expect(keepAlives).toEqual(['off'])
    })
  })

  describe('when its connection has a stream that can not turn keepalive on', () => {
    it('should still connect', async () => {
      const stream = () =>
        Object.assign(new Socket(), { setKeepAlive: undefined })
      await expect(
        connect({
          connectionString,
          stream: stream as unknown as PoolConfig['stream']
        })
      ).resolves.toBeUndefined()
    })
  })
})
