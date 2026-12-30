import { Bus, handlerFor, Logger } from '@node-ts/bus-core'
import {
  CrashTestCommand,
  ServerAddress,
  transportConnectionTests,
  UnreliableServer
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { createClient } from 'redis'
import { Mock } from 'typemoq'
import { RedisTransport } from './redis-transport'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380'
const { hostname, port } = new URL(redisUrl)

// Every key this run makes starts with it, so the run only ever touches its own keys
const keyPrefix = `node-ts-bus-connection-test-${randomUUID()}`

const connectionName = 'node-ts-bus-connection-test'

jest.setTimeout(30_000)

describe('RedisTransport', () => {
  afterAll(async () => {
    const redis = await createClient({ url: redisUrl }).connect()
    const keys = await redis.keys(`${keyPrefix}:*`)
    if (keys.length) {
      await redis.unlink(keys)
    }
    await redis.close()
  })

  const redisAddress = { host: hostname, port: Number(port || 6379) }
  const createTransport = (server: ServerAddress) => {
    const url = new URL(redisUrl)
    url.hostname = server.host
    url.port = String(server.port)
    return new RedisTransport({
      queueName: '@node-ts/bus-redis-connection-test',
      keyPrefix,
      visibilityTimeoutMs: 3_000,
      connection: { url: url.toString(), name: connectionName }
    })
  }

  describe('when the time to close it is up while it waits for a read', () => {
    const server = new UnreliableServer(redisAddress)

    afterAll(async () => server.close())

    it('should close its connections', async () => {
      const bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(createTransport(await server.listen()))
        .withAutoProvision()
        .withShutdownTimeout(1_000)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await bus.initialize()
      await bus.start()
      const redis = await createClient({ url: redisUrl }).connect()
      const isReading = async () =>
        (await redis.sendCommand<string>(['CLIENT', 'LIST']))
          .split('\n')
          .some(client =>
            new RegExp(`name=${connectionName} .*flags=b.*cmd=xreadgroup`).test(
              client
            )
          )
      while (!(await isReading())) {
        await setImmediate()
      }
      await redis.close()
      server.mode = 'frozen'
      const startedAt = performance.now()
      await bus.dispose()
      await server.allClosed()
      // stop() waits 3 seconds for a read
      expect(performance.now() - startedAt).toBeLessThan(2_500)
    })
  })

  describe('when a connection is lost and its reconnectStrategy gives up', () => {
    const server = new UnreliableServer(redisAddress)

    afterAll(async () => server.close())

    it('should not be live or ready, and not show what it connects with', async () => {
      const user = `health-${randomUUID()}`
      const redis = await createClient({ url: redisUrl }).connect()
      await redis.sendCommand([
        ...['ACL', 'SETUSER', user, 'on', `>${user}`],
        ...['~*', '&*', '+@all']
      ])
      const { host, port: proxyPort } = await server.listen()
      const queueName = `health-queue-${randomUUID()}`
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new RedisTransport({
            queueName,
            keyPrefix,
            connection: {
              url: `redis://${user}:${user}@${host}:${proxyPort}`,
              socket: { reconnectStrategy: false }
            }
          })
        )
        .withAutoProvision()
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await sut.initialize()
      await sut.start()
      // Redis answers the first read within a second
      while (!sut.health().ready) {
        await setTimeout(20)
      }
      server.drop()
      while (sut.health().live) {
        await setTimeout(20)
      }
      const health = sut.health()
      expect(health).toMatchObject({
        ready: false,
        status: 'unhealthy',
        transport: {
          status: 'failed',
          reason: 'Gave up on a connection to Redis'
        }
      })
      const shown = JSON.stringify(health)
      expect(
        [user, queueName, host, `${proxyPort}`].filter(text =>
          shown.includes(text)
        )
      ).toEqual([])
      await sut.dispose()
      await redis.sendCommand(['ACL', 'DELUSER', user])
      await redis.close()
    })
  })

  describe('when its consumer group does not exist', () => {
    it('should not be ready until it does', async () => {
      const transport = new RedisTransport({
        queueName: `health-group-${randomUUID()}`,
        keyPrefix,
        connection: { url: redisUrl }
      })
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withResourceVerification(false)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await sut.initialize()
      await sut.start()
      while (sut.health().transport.status !== 'down') {
        await setTimeout(20)
      }
      await setTimeout(1_500)
      expect(sut.health()).toMatchObject({ live: true, ready: false })
      await sut.provision()
      while (!sut.health().ready) {
        await setTimeout(20)
      }
      await sut.dispose()
    })
  })

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(createTransport(redisAddress).connectionHealth()).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(redisAddress, createTransport, {
    keepsConnecting: true,
    countsAbandonedDeliveries: true,
    noticesFrozenBroker: true
  })
})
