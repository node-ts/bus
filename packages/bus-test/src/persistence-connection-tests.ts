import { Bus, BusInstance, InMemoryQueue, Persistence } from '@node-ts/bus-core'
import { expectOutageReported, healthOnce } from './outage'
import { ServerAddress, UnreliableServer } from './unreliable-server'

/**
 * A suite of tests of what `bus.health()` reports when the database of a persistence goes away or stops answering, and
 * when it's back. It runs the persistence through a TCP proxy, which it takes down and freezes.
 * @param database where the database listens
 * @param createPersistence Creates a persistence that connects to the address it's given instead, which is a new one each
 * time. It has to store messages to send later.
 * @param confidential what the health may not show, such as the user and password it connects with. The address is always
 * checked.
 */
export const persistenceConnectionTests = (
  database: ServerAddress,
  createPersistence: (address: ServerAddress) => Persistence,
  confidential: string[] = []
): void => {
  jest.setTimeout(60_000)

  describe('when the database is not reliable', () => {
    let server: UnreliableServer
    let address: ServerAddress
    let persistence: Persistence
    let bus: BusInstance

    beforeEach(async () => {
      server = new UnreliableServer(database)
      address = await server.listen()
      persistence = createPersistence(address)
      bus = Bus.configure()
        .withTransport(new InMemoryQueue({ receiveTimeoutMs: 100 }))
        .withPersistence(persistence)
        .withLogger(() => ({
          debug: () => undefined,
          trace: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
          fatal: () => undefined
        }))
        .withAutoProvision()
        .build()
    })

    afterEach(async () => {
      await bus.dispose()
      await server.close()
    })

    it.each([
      ['goes away', 'down' as const],
      ['stops answering', 'frozen' as const]
    ])(
      'should report when the database %s, stay live and ready, and recover by itself',
      async (_, mode) => {
        expect(persistence.connectionHealth?.()).toBeDefined()
        await bus.initialize()
        await bus.start()
        await healthOnce(
          bus,
          health =>
            health.status === 'healthy' && health.persistence.status === 'up'
        )
        await expectOutageReported(bus, server, mode, 'persistence', [
          `${address.port}`,
          address.host,
          ...confidential
        ])
        expect(bus.health().persistence.status).toEqual('up')
      },
      120_000
    )
  })
}
