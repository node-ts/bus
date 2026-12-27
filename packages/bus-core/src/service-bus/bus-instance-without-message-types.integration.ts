import {
  Command,
  defineCommand,
  Message,
  MessageTypes
} from '@node-ts/bus-messages'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { JsonSerializer, MessageSerializer, Serializer } from '../serialization'
import { InMemoryQueue } from '../transport'
import { CoreDependencies } from '../util'
import { defineWorkflow, InMemoryPersistence, WorkflowState } from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'

/**
 * An in-memory queue that writes and reads each message as JSON, as a broker's transport does
 */
class SerializingQueue extends InMemoryQueue {
  private messageSerializer: MessageSerializer

  prepare(coreDependencies: CoreDependencies): void {
    super.prepare(coreDependencies)
    this.messageSerializer = coreDependencies.messageSerializer
  }

  async send(...[command, ...rest]: Parameters<InMemoryQueue['send']>) {
    return super.send(this.passThroughJson(command), ...rest)
  }

  async publish(...[event, ...rest]: Parameters<InMemoryQueue['publish']>) {
    return super.publish(this.passThroughJson(event), ...rest)
  }

  private passThroughJson<TMessage extends Message>(message: TMessage) {
    return this.messageSerializer.deserialize(
      this.messageSerializer.serialize(message)
    ) as TMessage
  }
}

/**
 * Restores nothing itself, so stands in for a custom serializer that might
 */
class CustomSerializer implements Serializer {
  private readonly json = new JsonSerializer()
  serialize = this.json.serialize.bind(this.json) as Serializer['serialize']
  deserialize = this.json.deserialize.bind(
    this.json
  ) as Serializer['deserialize']
  toPlain = this.json.toPlain.bind(this.json) as Serializer['toPlain']
  toClass = this.json.toClass.bind(this.json) as Serializer['toClass']
}

class ReserveRoom extends Command {
  static NAME = '@node-ts/bus-core/reserve-room'
  $name = ReserveRoom.NAME
  $version = 0

  constructor(
    readonly roomId: string,
    readonly guests: { name: string }[],
    readonly details?: any
  ) {
    super()
  }

  guestNames(): string {
    return this.guests.map(({ name }) => name).join(' and ')
  }
}

const cancelRoom = defineCommand('@node-ts/bus-core/cancel-room')<{
  roomId: string
}>()

class ReservationState extends WorkflowState {
  static NAME = '@node-ts/bus-core/reservation-state'
  $name = ReservationState.NAME
  roomId: string
  steps: string[]
  details?: any
}

const messageTypes: MessageTypes = {
  messages: {
    [ReserveRoom.NAME]: 'ReserveRoom',
    [ReservationState.NAME]: 'ReservationState'
  },
  types: {
    ReserveRoom: { fields: {} },
    ReservationState: { class: ReservationState, fields: {} }
  }
}

/**
 * Collects the warnings of every logger of a bus
 */
const warningsLogger = (warnings: string[]) => (): Logger => ({
  debug: () => undefined,
  trace: () => undefined,
  info: () => undefined,
  warn: message => void warnings.push(message),
  error: () => undefined,
  fatal: () => undefined
})

describe('BusInstance', () => {
  describe('when handling messages without message types', () => {
    const received: Message[] = []
    const stepsBefore: string[][] = []
    const warnings: string[] = []

    beforeAll(async () => {
      const queue = new SerializingQueue()
      const sut = Bus.configure()
        .withLogger(warningsLogger(warnings))
        .withTransport(queue)
        .withHandler(
          handlerFor(ReserveRoom, command => void received.push(command)),
          handlerFor(cancelRoom, command => void received.push(command))
        )
        .withWorkflow(
          defineWorkflow(ReservationState)
            .startedBy(ReserveRoom, ({ roomId }) => ({
              roomId,
              steps: ['reserved']
            }))
            .when(
              cancelRoom,
              { lookup: ({ roomId }) => roomId, mapsTo: 'roomId' },
              (_, state) => {
                stepsBefore.push(state.steps)
                return { steps: [...state.steps, 'cancelled'] }
              }
            )
        )
        .build()
      await sut.initialize()
      await sut.start()
      await sut.send(
        new ReserveRoom('room-1', [{ name: 'Ada' }, { name: 'Grace' }])
      )
      await queue.idle()
      await sut.send(cancelRoom({ roomId: 'room-1' }))
      await queue.idle()
      await sut.send(cancelRoom({ roomId: 'room-1' }))
      await queue.idle()
      await sut.dispose()
    })

    it('should receive a message class as an instance of it, with its methods', () => {
      const [message] = received
      expect(message).toBeInstanceOf(ReserveRoom)
      expect((message as ReserveRoom).guestNames()).toEqual('Ada and Grace')
    })

    it('should receive a defined message as a plain object', () => {
      expect(received[1]).toEqual(cancelRoom({ roomId: 'room-1' }))
      expect(Object.getPrototypeOf(received[1])).toBe(Object.prototype)
    })

    it('should keep workflow state between messages', () => {
      expect(stepsBefore).toEqual([['reserved'], ['reserved', 'cancelled']])
    })

    it('should not warn', () => {
      expect(warnings).toEqual([])
    })
  })

  describe('when JSON loses a value that the compiler cannot see', () => {
    const details = { stay: [{ checkIn: new Date() }] }

    /**
     * Sends two messages with a Date in a field typed `any`, on a bus that handles or stores it as `register` says
     * @returns what the bus warned about
     */
    const sendTwice = async (
      register: (configuration: BusConfiguration) => BusConfiguration
    ): Promise<string[]> => {
      const warnings: string[] = []
      const queue = new InMemoryQueue()
      const sut = register(
        Bus.configure()
          .withLogger(warningsLogger(warnings))
          .withTransport(queue)
          .withPersistence(new InMemoryPersistence())
      ).build()
      await sut.initialize()
      await sut.start()
      await sut.send(new ReserveRoom('room-1', [], details))
      await sut.send(new ReserveRoom('room-2', [], details))
      await queue.idle()
      await sut.dispose()
      return warnings
    }

    const reserveRoomHandler = handlerFor(ReserveRoom, () => undefined)

    it('should warn once about a sent message that the bus handles', async () => {
      const warnings = await sendTwice(configuration =>
        configuration.withHandler(reserveRoomHandler)
      )
      expect(warnings).toEqual([
        expect.stringContaining(
          `${ReserveRoom.NAME} was sent with details.stay.0.checkIn (Date), which JSON can't restore`
        )
      ])
      expect(warnings[0]).toContain('Call withMessageTypes()')
    })

    it('should warn once about workflow state that it saves', async () => {
      const warnings = await sendTwice(configuration =>
        configuration.withWorkflow(
          defineWorkflow(ReservationState).startedBy(
            ReserveRoom,
            ({ roomId }) => ({
              roomId,
              steps: [],
              details: { nights: new Set([1]) }
            })
          )
        )
      )
      expect(warnings).toEqual([
        expect.stringContaining(`${ReserveRoom.NAME} was sent with`),
        expect.stringContaining(
          `The state of ${ReservationState.NAME} was saved with details.nights (Set), which JSON can't restore`
        )
      ])
    })

    it('should not warn about a message that it does not handle', async () => {
      const warnings = await sendTwice(configuration =>
        configuration.withHandler(handlerFor(cancelRoom, () => undefined))
      )
      expect(warnings).toEqual([])
    })

    it('should not warn when it has message types', async () => {
      const warnings = await sendTwice(configuration =>
        configuration
          .withMessageTypes(messageTypes)
          .withHandler(reserveRoomHandler)
      )
      expect(warnings).toEqual([])
    })

    it('should not warn with a custom serializer, which may restore it', async () => {
      const warnings = await sendTwice(configuration =>
        configuration
          .withSerializer(new CustomSerializer())
          .withHandler(reserveRoomHandler)
      )
      expect(warnings).toEqual([])
    })
  })

  describe('when a message cannot be walked to look for values JSON loses', () => {
    const received: Message[] = []

    beforeAll(async () => {
      const queue = new InMemoryQueue()
      const sut = Bus.configure()
        .withLogger(warningsLogger([]))
        .withTransport(queue)
        .withHandler(
          handlerFor(ReserveRoom, command => void received.push(command))
        )
        .build()
      await sut.initialize()
      await sut.start()
      const unreadable = Object.defineProperty({}, 'broken', {
        enumerable: true,
        get: () => {
          throw new Error('Unreadable')
        }
      })
      await sut.send(new ReserveRoom('room-1', [], unreadable))
      await queue.idle()
      await sut.dispose()
    })

    it('should still send it', () => {
      expect(received).toHaveLength(1)
    })
  })
})
