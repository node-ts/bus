import {
  Bus,
  BusInstance,
  handlerFor,
  InvalidOperation,
  Transport
} from '@node-ts/bus-core'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { messageTypes, TestCommand, TestEvent } from './helpers'
import { expectOutageReported, healthOnce } from './outage'
import { ServerAddress, UnreliableServer } from './unreliable-server'

/**
 * What the transport can't be tested for
 */
export interface TransportConnectionTestOptions {
  /**
   * Whether `connect()` goes on trying while the broker can't be reached, rather than reject
   * @default false
   */
  keepsConnecting?: boolean | undefined
  /**
   * Whether the transport reports `abandonedDeliveries` and implements `setAside()`
   * @default false
   */
  countsAbandonedDeliveries?: boolean | undefined
  /**
   * Whether the broker's client waits for a broker that stopped answering to close the connection too, on a socket that
   * doesn't keep the process running. The suite then only checks that `dispose()` settles, so test in the transport's
   * package that a process ends.
   * @default false
   */
  leavesFrozenConnections?: boolean | undefined
  /**
   * Whether `connectionHealth()` reports within a minute that the broker stopped answering
   * @default false
   */
  noticesFrozenBroker?: boolean | undefined
  /**
   * What `bus.health()` may not show, such as the user and password it connects with. The address and the name of the
   * queue are always checked.
   */
  confidential?: string[] | undefined
}

/**
 * A suite of tests of what a transport does when its broker goes away or stops answering, and when the bus is stopped or
 * disposed meanwhile. It runs the transport through a TCP proxy, which it takes down and freezes.
 *
 * It checks that:
 *   - the bus refuses to send and publish until it's initialized, and once it's disposed
 *   - the bus can connect again after `connect()` fails, and that a failed attempt leaves no connection open
 *   - a bus that's started while it's stopping receives messages
 *   - `dispose()` settles and closes every connection once its signal is aborted, whatever the transport is waiting for,
 *     and that all of it then rejects or settles
 *   - a message that couldn't be settled is delivered again
 *   - with `connectionHealth()`, `bus.health()` reports when the broker goes away, and with `noticesFrozenBroker` when it
 * stops answering, and when it's back, without a restart, and that the bus stays live and ready meanwhile
 *   - with `countsAbandonedDeliveries`, that delivery is counted apart from failed attempts, until the message is retried
 * @param broker where the broker listens
 * @param createTransport Creates a transport that connects to the address it's given instead, which is a new one each time.
 * They all use the same queue. For a transport that hides a message while it's handled, that shouldn't take over a few
 * seconds.
 * @param options What the transport can't be tested for
 */
export const transportConnectionTests = (
  broker: ServerAddress,
  createTransport: (address: ServerAddress) => Transport,
  {
    keepsConnecting = false,
    countsAbandonedDeliveries = false,
    leavesFrozenConnections = false,
    noticesFrozenBroker = false,
    confidential = []
  }: TransportConnectionTestOptions = {}
): void => {
  jest.setTimeout(60_000)

  describe('when the broker is not reliable', () => {
    let server: UnreliableServer
    let address: ServerAddress
    let transport: Transport
    let bus: BusInstance
    let handled: EventEmitter
    /**
     * Holds up the handler of one message. Others may be left over from an earlier test, since they share a queue.
     */
    let held: { value: string; until: Promise<void> } | undefined

    const build = (address: ServerAddress) => {
      transport = createTransport(address)
      return Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(transport)
        .withLogger(() => ({
          debug: () => undefined,
          trace: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
          fatal: () => undefined
        }))
        .withHandler(
          handlerFor(TestCommand, async ({ value }) => {
            if (value === held?.value) {
              handled.emit('held')
              await held.until
            }
            handled.emit(value)
          })
        )
        .withAutoProvision()
        .build()
    }

    /**
     * Closes the transport as the bus does once its time to close is up
     */
    const disposeOutOfTime = async () =>
      transport.dispose!({ signal: AbortSignal.abort() })

    /**
     * Loses the connection while a message is handled, then makes a new bus, as when the process is started again
     * @returns the value of the message
     */
    const abandonMessage = async (): Promise<string> => {
      await bus.initialize()
      await bus.start()
      let release: () => void = () => undefined
      const value = randomUUID()
      held = { value, until: new Promise(resolve => (release = resolve)) }
      const handling = once(handled, 'held')
      await bus.send(new TestCommand(value, new Date()))
      await handling
      server.mode = 'frozen'
      const stopping = bus.stop()
      const finished = once(handled, value)
      release()
      await finished
      await disposeOutOfTime()
      await stopping
      await allClosedWhenFrozen()
      // As when the process ends, so the broker sees that the connection is gone
      await server.close()

      held = undefined
      server = new UnreliableServer(broker)
      bus = build(await server.listen())
      await bus.initialize()
      return value
    }

    /**
     * Resolves once the transport has closed every connection to a broker that stopped answering
     */
    const allClosedWhenFrozen = async () => {
      if (!leavesFrozenConnections) {
        await server.allClosed()
      }
    }

    const isReceiving = async () => {
      const value = randomUUID()
      const received = once(handled, value)
      await bus.send(new TestCommand(value, new Date()))
      await received
    }

    beforeEach(async () => {
      handled = new EventEmitter()
      held = undefined
      server = new UnreliableServer(broker)
      address = await server.listen()
      bus = build(address)
    })

    afterEach(async () => {
      await bus.dispose()
      await server.close()
    })

    it('should refuse to send and publish before it is initialized', async () => {
      const command = new TestCommand(randomUUID(), new Date())
      await expect(bus.send(command)).rejects.toBeInstanceOf(InvalidOperation)
      await expect(bus.publish(new TestEvent())).rejects.toBeInstanceOf(
        InvalidOperation
      )
    })

    it('should connect again after it could not', async () => {
      server.mode = 'down'
      const initializing = bus.initialize()
      if (keepsConnecting) {
        server.mode = 'up'
        await initializing
      } else {
        await expect(initializing).rejects.toBeInstanceOf(Error)
        await server.allClosed()
        server.mode = 'up'
        await bus.initialize()
      }
      await bus.start()
      await isReceiving()
    })

    it('should connect when it is provisioned and initialized at once', async () => {
      await Promise.all([bus.provision(), bus.initialize()])
      await bus.start()
      await isReceiving()
    })

    it('should receive when it is started while it stops', async () => {
      await bus.initialize()
      await bus.start()
      await Promise.all([bus.stop(), bus.start()])
      await isReceiving()
    })

    it('should close its connections when it is disposed', async () => {
      await bus.initialize()
      await bus.start()
      await isReceiving()
      await bus.dispose()
      await server.allClosed()
    })

    it('should refuse to send and publish once it is disposed', async () => {
      await bus.initialize()
      await bus.dispose()
      const command = new TestCommand(randomUUID(), new Date())
      await expect(bus.send(command)).rejects.toBeInstanceOf(InvalidOperation)
      await expect(bus.publish(new TestEvent())).rejects.toBeInstanceOf(
        InvalidOperation
      )
    })

    it('should stop connecting to a broker that never answers', async () => {
      server.mode = 'frozen'
      const initializing = expect(bus.initialize()).rejects.toBeInstanceOf(
        Error
      )
      await server.connected()
      await disposeOutOfTime()
      await initializing
      await allClosedWhenFrozen()
    })

    it('should close when the broker stops answering before it starts', async () => {
      await bus.initialize()
      server.mode = 'frozen'
      await disposeOutOfTime()
      await allClosedWhenFrozen()
    })

    it('should close when the broker stops answering while it waits for a message', async () => {
      await bus.initialize()
      await bus.start()
      await isReceiving()
      server.mode = 'frozen'
      const stopping = bus.stop()
      await disposeOutOfTime()
      await stopping
      await allClosedWhenFrozen()
    })

    it('should close as soon as the time is up when the broker stops answering after the bus has stopped', async () => {
      await bus.initialize()
      await bus.start()
      await isReceiving()
      await bus.stop()
      server.mode = 'frozen'
      const outOfTime = new AbortController()
      const closing = transport.dispose!({ signal: outOfTime.signal })
      await new Promise(resolve => setTimeout(resolve, 100))
      const startedAt = Date.now()
      outOfTime.abort()
      await closing
      await allClosedWhenFrozen()
      expect(Date.now() - startedAt).toBeLessThan(1_000)
    })

    it('should close when the broker stops answering while a message is handled, which is delivered again', async () => {
      const value = await abandonMessage()
      const deliveredAgain = once(handled, value)
      await bus.start()
      await expect(deliveredAgain).resolves.toBeDefined()
    })

    it.each([
      ['goes away', 'down' as const],
      ...(noticesFrozenBroker
        ? [['stops answering', 'frozen'] as [string, 'frozen']]
        : [])
    ])(
      'should report when the broker %s, stay live and ready, and recover by itself',
      async (_, mode) => {
        // It's optional, and whether it's there is only known once a transport is created
        if (!transport.connectionHealth) {
          return
        }
        expect(bus.health()).toMatchObject({ live: true, ready: false })
        await bus.initialize()
        await bus.start()
        await healthOnce(bus, ({ status }) => status === 'healthy')
        await expectOutageReported(bus, server, mode, 'transport', [
          `${address.port}`,
          address.host,
          transport.endpointName,
          ...confidential
        ])
        await isReceiving()
      },
      120_000
    )

    if (countsAbandonedDeliveries) {
      it('should count that delivery as abandoned, even after the message is set aside, until it is retried', async () => {
        const value = await abandonMessage()
        await transport.start?.()
        const counts: [number, number | undefined][] = []
        const readAgain = async () => {
          while (true) {
            const message = await transport.readNextMessage()
            if ((message?.domainMessage as TestCommand)?.value === value) {
              counts.push([
                message!.failedAttempts,
                message!.abandonedDeliveries
              ])
              return message!
            }
            if (message) {
              await transport.deleteMessage(message)
            }
          }
        }

        await transport.setAside!(await readAgain(), 0)
        await transport.setAside!(await readAgain(), 10)
        await transport.returnMessage(await readAgain(), 0)
        await transport.setAside!(await readAgain(), 10)
        await transport.deleteMessage(await readAgain())
        await transport.stop?.()

        expect(counts).toEqual([
          [0, 1],
          [0, 1],
          [0, 1],
          [1, 0],
          [1, 0]
        ])
      })
    }
  })
}
