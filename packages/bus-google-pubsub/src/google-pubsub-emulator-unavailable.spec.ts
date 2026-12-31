import { handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { createServer } from 'node:net'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { configureBus, createProjectId } from './test'

describe('when the Pub/Sub emulator is not listening', () => {
  let address: string
  const previous = process.env.PUBSUB_EMULATOR_HOST

  beforeAll(async () => {
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const bound = server.address()
    if (!bound || typeof bound === 'string') {
      throw new Error('Expected a loopback TCP address')
    }
    address = `127.0.0.1:${bound.port}`
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve()))
    )
    process.env.PUBSUB_EMULATOR_HOST = address
  })

  afterAll(() => {
    if (previous === undefined) {
      delete process.env.PUBSUB_EMULATOR_HOST
    } else {
      process.env.PUBSUB_EMULATOR_HOST = previous
    }
  })

  it.concurrent.each(['provision', 'initialize'] as const)(
    '%s fails quickly and names the configured endpoint',
    async operation => {
      const bus = configureBus(
        new GooglePubSubTransport({
          queueName: 'unavailable-emulator',
          projectId: createProjectId()
        })
      )
        .withHandler(
          handlerFor(
            defineCommand('test/emulator-check')<object>(),
            () => undefined
          )
        )
        .build()
      const started = performance.now()
      try {
        await expect(bus[operation]()).rejects.toThrow(
          new RegExp(`PUBSUB_EMULATOR_HOST.*${address}`)
        )
        expect(performance.now() - started).toBeLessThan(8_000)
      } finally {
        await bus.dispose()
      }
    },
    75_000
  )
})
