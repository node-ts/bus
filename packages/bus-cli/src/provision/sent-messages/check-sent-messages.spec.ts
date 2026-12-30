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
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { CommandOutput } from '../../generate-message-types/run-generate-message-types'
import { ProvisionReport } from '../provision-report'
import { runProvision } from '../run-provision'
import {
  findSentMessages,
  FindSentMessages,
  NotFoundReason
} from './find-sent-messages'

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
      configure = bus => bus,
      // The command does it in a process of its own, which only its compiled code can start
      find = async request => findSentMessages(request)
    }: {
      args?: string[]
      modulePath?: string
      cwd?: string
      transport?: TopicQueue
      configure?: (bus: BusConfiguration) => BusConfiguration
      find?: FindSentMessages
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
      async () => ({ [exportName]: configuration }),
      find
    )
    return { exitCode, logs, errors, wasProvisioned: transport.wasProvisioned }
  }

  const unknownIn = async (
    exportName: string,
    modulePath?: string
  ): Promise<string[] | undefined> => {
    const { logs } = await run(exportName, { args: ['--json'], modulePath })
    const { unknownSentMessages } = JSON.parse(logs[0]) as ProvisionReport
    return unknownSentMessages?.map(({ name }) => name)
  }

  describe('when a handler sends a message the bus was not told about', () => {
    let result: Result

    beforeAll(async () => {
      result = await run('default')
    })

    it('should warn with its name, each place it is sent and the fix', () => {
      expect(result.errors).toEqual([
        [
          "Warning: The code sends a message that the bus wasn't told about:",
          '  fixture/room-reserved  src/buses.ts:28, src/buses.ts:30',
          'No topic or exchange is provisioned for it, so sending it fails, unless something else creates one that this service may send to. If this bus sends it, add it to withSentMessages() where the bus is configured.'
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

  describe('when handlers are registered by statements of their own', () => {
    it.each([
      'by-statement',
      'by-assignment',
      'in-loop',
      'by-variable',
      'by-import'
    ])('should find what they send, %s', async module => {
      expect(await unknownIn('bus', `src/registered/${module}.ts`)).toEqual([
        'fixture/room-reserved'
      ])
    })
  })

  describe('when a message is sent with another bus', () => {
    it('should not guess which, when a helper that they share configures both', async () => {
      expect(
        await unknownIn('bus', 'src/registered/shared-helper.ts')
      ).toBeUndefined()
    })

    it('should pass it over when the bus is from a package', async () => {
      expect(await unknownIn('bus', 'src/registered/of-package.ts')).toEqual([
        'fixture/room-full'
      ])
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
      ['the export is not found', ['missing'], /no export named missing/],
      [
        'there is no source',
        ['default', { modulePath: 'dist/missing.js' }],
        /source of dist\/missing\.js wasn't found.*--entry/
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

  describe('when the check goes wrong', () => {
    const find: FindSentMessages = async () => ({
      reason: NotFoundReason.Failed,
      description: 'only 100 MB of memory is free'
    })

    it('should provision, and then say that it was not checked', async () => {
      const { exitCode, errors, wasProvisioned } = await run('default', {
        find
      })
      expect(wasProvisioned).toEqual(true)
      expect(errors).toEqual([
        expect.stringMatching(
          /^Warning: .*weren't checked: only 100 MB .*--no-sent-message-check/
        )
      ])
      expect(exitCode).toEqual(0)
    })

    it('should provision nothing with --strict', async () => {
      const { exitCode, wasProvisioned } = await run('default', {
        find,
        args: ['--strict']
      })
      expect(wasProvisioned).toEqual(false)
      expect(exitCode).toEqual(1)
    })
  })

  describe('when a warning could stop the provisioning', () => {
    it.each<[string, string[], boolean]>([
      ['check once the bus is provisioned', [], true],
      ['check before that with --strict', ['--strict'], false]
    ])('should %s', async (_name, args, expected) => {
      const transport = new TopicQueue()
      let wasProvisioned: boolean | undefined
      await run('default', {
        args,
        transport,
        find: async () => {
          wasProvisioned = transport.wasProvisioned
          return { messages: [] }
        }
      })
      expect(wasProvisioned).toEqual(expected)
    })
  })

  describe('with --no-sent-message-check', () => {
    it('should not read the source', async () => {
      let wasRead = false
      const { exitCode, errors, logs } = await run('default', {
        args: ['--no-sent-message-check', '--json'],
        find: async () => {
          wasRead = true
          return { messages: [] }
        }
      })
      expect(wasRead).toEqual(false)
      expect(errors).toEqual([])
      expect(JSON.parse(logs[0])).not.toHaveProperty('unknownSentMessages')
      expect(exitCode).toEqual(0)
    })

    it.each([['--strict'], ['--entry', 'src/buses.ts']])(
      'should refuse %s, which needs the check',
      async (...args) => {
        const { exitCode, errors } = await run('default', {
          args: ['--no-sent-message-check', ...args]
        })
        expect(errors[0]).toContain(`that ${args[0]} is for`)
        expect(exitCode).toEqual(2)
      }
    )
  })

  describe('with --entry', () => {
    it('should read that source, when it cannot be found from the module', async () => {
      const { errors, exitCode } = await run('default', {
        modulePath: 'bundle/main.js',
        args: ['--entry', 'src/buses.ts']
      })
      expect(errors).toEqual([expect.stringContaining('room-reserved')])
      expect(exitCode).toEqual(0)
    })

    it.each([
      ['does not exist', 'src/nope.ts', /src\/nope\.ts, doesn't exist/],
      ['is a folder', 'src', /src, doesn't exist/],
      ['is not TypeScript', 'package.json', /which package\.json isn't/],
      [
        'does not export the bus',
        'src/messages.ts',
        /src\/messages\.ts has no export named default/
      ]
    ])(
      'should exit with 2 and provision nothing when it %s',
      async (_name, entry, problem) => {
        const { exitCode, errors, wasProvisioned } = await run('default', {
          args: ['--entry', entry]
        })
        expect(errors).toEqual([expect.stringMatching(problem)])
        expect(exitCode).toEqual(2)
        expect(wasProvisioned).toEqual(false)
      }
    )
  })

  describe('when the source has no tsconfig, or one that cannot be read', () => {
    // Inside the package, so that @node-ts/bus-core resolves, with a package.json as the root of a repository
    const service = join(__dirname, '../../../tmp/check-sent-messages')

    beforeEach(() => {
      rmSync(service, { recursive: true, force: true })
      mkdirSync(join(service, '.git'), { recursive: true })
      cpSync(join(FIXTURE, 'package.json'), join(service, 'package.json'))
      cpSync(join(FIXTURE, 'src'), join(service, 'src'), { recursive: true })
    })

    afterEach(() => rmSync(service, { recursive: true, force: true }))

    it('should read TypeScript without one, as Node.js runs it', async () => {
      const { errors } = await run('default', { cwd: service })
      expect(errors).toEqual([expect.stringContaining('room-reserved')])
    })

    it.each([
      [['--strict'], 1],
      [[], 0]
    ])(
      'should name the tsconfig that cannot be read, with %j',
      async (args, expected) => {
        writeFileSync(
          join(service, 'tsconfig.json'),
          JSON.stringify({ extends: 'not-installed/tsconfig.json' })
        )
        const { errors, exitCode } = await run('default', {
          cwd: service,
          args
        })
        expect(errors).toEqual([
          expect.stringMatching(/tsconfig\.json can't be read: .*not-installed/)
        ])
        expect(exitCode).toEqual(expected)
      }
    )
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
