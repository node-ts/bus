import { Bus, handlerFor, Logger } from '@node-ts/bus-core'
import {
  CrashTestCommand,
  ServerAddress,
  transportConnectionTests,
  UnreliableServer
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { createClient } from 'redis'
import { Mock } from 'typemoq'
import { RedisTransport } from './redis-transport'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380'
const { hostname, port } = new URL(redisUrl)

// Every key this run makes starts with it, so the run only ever touches its own keys
const keyPrefix = `node-ts-bus-connection-test-${randomUUID()}`

const connectionName = 'node-ts-bus-connection-test'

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

  transportConnectionTests(redisAddress, createTransport, {
    keepsConnecting: true,
    countsAbandonedDeliveries: true
  })
})
