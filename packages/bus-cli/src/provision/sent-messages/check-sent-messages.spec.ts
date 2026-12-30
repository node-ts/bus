import {
  Bus,
  BusConfiguration,
  handlerFor,
  InMemoryPersistence,
  InMemoryQueue,
  Logger,
  ProvisioningPlan,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { CommandOutput } from '../../generate-message-types/run-generate-message-types'
import { ProvisionReport } from '../provision-report'
import { runProvision } from '../run-provision'

const FIXTURE = join(__dirname, '../../../test/sent-messages')

const ReserveRoom = defineCommand('fixture/reserve-room')<{ room: string }>()
const RoomReserved = defineEvent('fixture/room-reserved')<{ room: string }>()

/**
 * An in-memory queue that says it has a topic for each message, and records whether they were provisioned
 */
class TopicQueue extends InMemoryQueue {
  wasProvisioned = false

  constructor(readonly hasMessageTopics = true) {
    super()
  }

  async provision({
    messageNames
  }: TransportProvisionOptions): Promise<ProvisioningPlan> {
    this.wasProvisioned = true
    return {
      adapter: 'TopicQueue',
      resources: messageNames.map(name => ({ type: 'topic', name }))
    }
  }
}

interface Result {
  exitCode: number
  logs: string[]
  errors: string[]
  wasProvisioned: boolean
}

// Reading a project with the type checker takes a few seconds on a busy machine
jest.setTimeout(30_000)

describe('checkSentMessages', () => {
  /**
   * Provisions a bus that handles ReserveRoom, as if it was one of the fixture's exports. Its module is only read.
   */
  const run = async (
    exportName: string,
    {
      args = [],
      modulePath = 'src/buses.ts',
      cwd = FIXTURE,
      transport = new TopicQueue(),
      configure = bus => bus
    }: {
      args?: string[]
      modulePath?: string
      cwd?: string
      transport?: TopicQueue
      configure?: (bus: BusConfiguration) => BusConfiguration
    } = {}
  ): Promise<Result> => {
    const logs: string[] = []
    const errors: string[] = []
    const output: CommandOutput = {
      log: message => logs.push(message),
      error: message => errors.push(message)
    }
    const configuration = configure(
      Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withHandler(handlerFor(ReserveRoom, () => undefined))
    )
    const exitCode = await runProvision(
      [modulePath, '--export', exportName, ...args],
      output,
      cwd,
      async () => ({ [exportName]: configuration })
    )
    return { exitCode, logs, errors, wasProvisioned: transport.wasProvisioned }
  }

  const unknownIn = async (exportName: string): Promise<string[]> => {
    const { logs } = await run(exportName, { args: ['--json'] })
    const { unknownSentMessages } = JSON.parse(logs[0]) as ProvisionReport
    return unknownSentMessages!.map(({ name }) => name)
  }

  describe('when a handler sends a message the bus was not told about', () => {
    let result: Result

    beforeAll(async () => {
      result = await run('default')
    })

    it('should warn with its name, each place it is sent and the fix', () => {
      expect(result.errors).toEqual([
        [
          "Warning: The bus sends a message it wasn't told about, so no topic or exchange is provisioned for it, and sending it fails:",
          '  fixture/room-reserved  src/buses.ts:28, src/buses.ts:30',
          'Add it to withSentMessages() where the bus is configured.'
        ].join('\n')
      ])
    })

    it('should provision the bus', () => {
      expect(result.exitCode).toEqual(0)
      expect(result.wasProvisioned).toEqual(true)
    })
  })

  describe('when the bus was told about the message', () => {
    it.each<[string, (bus: BusConfiguration) => BusConfiguration]>([
      ['withSentMessages()', bus => bus.withSentMessages(RoomReserved)],
      [
        'its message types',
        bus =>
          bus.withMessageTypes({
            messages: {
              [ReserveRoom.NAME]: 'reserve-room',
              [RoomReserved.NAME]: 'room-reserved'
            },
            types: {
              'reserve-room': { fields: {} },
              'room-reserved': { fields: {} }
            }
          })
      ],
      [
        'a handler of its own',
        bus => bus.withHandler(handlerFor(RoomReserved, () => undefined))
      ]
    ])('should not warn, with %s', async (_name, configure) => {
      const { exitCode, errors } = await run('default', {
        configure,
        args: ['--strict']
      })
      expect(errors).toEqual([])
      expect(exitCode).toEqual(0)
    })
  })

  describe('when messages are declared and sent in every way', () => {
    it('should find each of them', async () => {
      expect(await unknownIn('everything')).toEqual([
        'fixture/audit-room',
        'fixture/charge-card',
        'fixture/guest-arrived',
        'fixture/remind-guest',
        'fixture/room-checked',
        'fixture/room-full',
        'fixture/room-reserved',
        'fixture/send-receipt'
      ])
    })

    it.each([
      ['withClassHandler', ['fixture/room-checked']],
      ['withClassWorkflow', ['fixture/room-checked']],
      ['withInterface', ['fixture/guest-arrived']],
      ['withObject', ['fixture/room-full']],
      ['withWorkflow', ['fixture/room-full']],
      ['inTransaction', ['fixture/charge-card', 'fixture/room-full']]
    ])('should find those of %s', async (exportName, names) => {
      expect(await unknownIn(exportName)).toEqual(names)
    })
  })

  describe('when it is not certain which message is sent', () => {
    it('should not guess', async () => {
      expect(await unknownIn('uncertain')).toEqual([])
    })
  })

  describe('with --strict', () => {
    it('should exit with 3 and provision nothing when a message is unknown', async () => {
      const { exitCode, errors, logs, wasProvisioned } = await run('default', {
        args: ['--strict', '--json']
      })
      expect(exitCode).toEqual(3)
      expect(errors[0]).toMatch(/^Nothing was provisioned\. .*room-reserved/s)
      expect(logs).toEqual([])
      expect(wasProvisioned).toEqual(false)
    })

    it.each<[string, Parameters<typeof run>, RegExp]>([
      [
        'the code configures several buses',
        ['besideAnotherBus'],
        /configures more than one bus/
      ],
      ['the export is not found', ['missing'], /doesn't export it/],
      [
        'there is no source',
        ['default', { modulePath: 'dist/missing.js' }],
        /source of dist\/missing\.js wasn't found.*--source/
      ]
    ])(
      'should exit with 1 and provision nothing when %s',
      async (_name, [exportName, options], reason) => {
        const { exitCode, errors, wasProvisioned } = await run(exportName, {
          ...options,
          args: ['--strict']
        })
        expect(exitCode).toEqual(1)
        expect(errors).toEqual([expect.stringMatching(reason)])
        expect(wasProvisioned).toEqual(false)
      }
    )
  })

  describe('when the messages cannot be checked', () => {
    it.each<[string, Parameters<typeof run>]>([
      ['several buses are configured', ['besideAnotherBus']],
      ['there is no source', ['default', { modulePath: 'dist/missing.js' }]]
    ])(
      'should provision without a word when %s',
      async (_name, [exportName, options]) => {
        const { exitCode, errors, logs, wasProvisioned } = await run(
          exportName,
          { ...options, args: ['--json'] }
        )
        expect(errors).toEqual([])
        expect(exitCode).toEqual(0)
        expect(wasProvisioned).toEqual(true)
        expect(JSON.parse(logs[0])).not.toHaveProperty('unknownSentMessages')
      }
    )
  })

  describe('when the source cannot be found from the module', () => {
    it('should read the one passed with --source', async () => {
      const { errors } = await run('default', {
        modulePath: 'bundle/main.js',
        args: ['--source', 'src/buses.ts']
      })
      expect(errors).toEqual([expect.stringContaining('room-reserved')])
    })
  })

  describe('when the bus does not have to know what it sends', () => {
    it.each<[string, NonNullable<Parameters<typeof run>[1]>]>([
      [
        'its transport has no topic for each message',
        { transport: new TopicQueue(false) }
      ],
      [
        'it creates topics as it sends',
        { configure: bus => bus.withAutoProvision() }
      ]
    ])('should not warn when %s', async (_name, options) => {
      const { exitCode, errors } = await run('default', {
        ...options,
        args: ['--strict']
      })
      expect(errors).toEqual([])
      expect(exitCode).toEqual(0)
    })

    it('should not warn when it is a scheduler', async () => {
      const errors: string[] = []
      const scheduler = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(new TopicQueue())
        .withPersistence(new InMemoryPersistence())
        .asScheduler()
      const exitCode = await runProvision(
        ['src/buses.ts', '--strict'],
        { log: () => undefined, error: message => errors.push(message) },
        FIXTURE,
        async () => ({ default: scheduler })
      )
      expect(errors).toEqual([])
      expect(exitCode).toEqual(0)
    })
  })
})
