import {
  Bus,
  BusConfiguration,
  InMemoryPersistence,
  InMemoryQueue,
  Logger,
  OutgoingMessage
} from '@node-ts/bus-core'
import { Mock } from 'typemoq'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import { ImportModule } from '../provision/load-bus-configuration'
import {
  StoredFailedChangeReport,
  StoredFailedListReport
} from './failed-report'
import { runFailed } from './run-failed'

const SECRET = 'a-secret-value'
const ERROR = { name: 'EndpointNotFound', message: 'Found no queue' }

class CapturedOutput implements CommandOutput {
  readonly logs: string[] = []
  readonly errors: string[] = []

  log(message: string): void {
    this.logs.push(message)
  }

  error(message: string): void {
    this.errors.push(message)
  }
}

/**
 * An in-memory persistence that records what's replayed and removed, and whether it was closed
 */
class ParkedPersistence extends InMemoryPersistence {
  readonly replayed: string[] = []
  readonly removed: string[] = []
  disposeCount = 0

  override async replayParkedOutgoingMessages(
    ids: string[]
  ): Promise<string[]> {
    this.replayed.push(...ids)
    return super.replayParkedOutgoingMessages(ids)
  }

  override async removeParkedOutgoingMessages(
    ids: string[]
  ): Promise<string[]> {
    this.removed.push(...ids)
    return super.removeParkedOutgoingMessages(ids)
  }

  async dispose(): Promise<void> {
    this.disposeCount++
  }

  /**
   * Stores replies and parks them
   */
  async park(
    messages: { id: string; name?: string }[],
    error = ERROR
  ): Promise<void> {
    await this.storeOutgoingMessages(
      messages.map(({ id, name = 'test/charged' }): OutgoingMessage => ({
        id,
        kind: 'reply',
        destination: SECRET,
        message: { $name: name, $version: 0, card: SECRET },
        attributes: {
          messageId: id,
          attributes: { SECRET },
          stickyAttributes: { SECRET }
        },
        headers: { SECRET },
        dueAt: new Date('2026-01-01T00:00:00.000Z')
      }))
    )
    await this.claimDueOutgoingMessages({
      replies: true,
      limit: messages.length,
      leaseMs: 1,
      maxLeaseMs: 1
    })
    await this.recordRefusedOutgoingMessages(
      messages.map(({ id }) => ({ id, attempts: 1, error })),
      1
    )
  }
}

const configure = (persistence: InMemoryPersistence): BusConfiguration =>
  Bus.configure()
    .withLogger(() => Mock.ofType<Logger>().object)
    .withTransport(new InMemoryQueue())
    .withPersistence(persistence)

describe('runFailed', () => {
  const run = async (args: string[], exported?: unknown) => {
    const output = new CapturedOutput()
    const load: ImportModule = async () => ({ default: exported })
    const exitCode = await runFailed(args, output, '/app', load)
    return { exitCode, ...output }
  }

  const runOn = async (persistence: ParkedPersistence, ...args: string[]) => {
    const [action, ...options] = args
    const result = await run(
      [action, 'bus.js', '--source', 'stored', ...options],
      configure(persistence)
    )
    expect(persistence.disposeCount).toBeGreaterThan(0)
    return result
  }

  describe('when listing with nothing parked', () => {
    it('should say so, and exit with 0 even when checking', async () => {
      const { exitCode, logs } = await runOn(
        new ParkedPersistence(),
        'list',
        '--check'
      )
      expect(exitCode).toEqual(0)
      expect(logs).toEqual([
        'Found no parked messages in the persistence of the bus in bus.js.'
      ])
    })
  })

  describe('when messages are parked', () => {
    let sut: ParkedPersistence

    beforeEach(async () => {
      sut = new ParkedPersistence()
      await sut.park([
        { id: 'a' },
        { id: 'b', name: 'test/declined' },
        { id: 'c' }
      ])
    })

    it('should list them with their errors, and nothing that is in them', async () => {
      const { exitCode, logs } = await runOn(sut, 'list')
      expect(exitCode).toEqual(0)
      expect(logs).toHaveLength(1)
      expect(logs[0]).toContain('Found 3 parked messages')
      expect(logs[0]).toContain('b  reply  test/declined')
      expect(logs[0]).toContain('EndpointNotFound: Found no queue')
      expect(logs[0]).not.toContain(SECRET)
    })

    it('should list them as JSON', async () => {
      const { logs } = await runOn(sut, 'list', '--json', '--id', 'b')
      expect(logs.join()).not.toContain(SECRET)
      expect(JSON.parse(logs[0]) as StoredFailedListReport).toEqual({
        formatVersion: 1,
        source: 'stored',
        messages: [
          {
            id: 'b',
            messageName: 'test/declined',
            kind: 'reply',
            dueAt: '2026-01-01T00:00:00.000Z',
            parkedAt: expect.stringMatching(/^\d{4}-.*Z$/),
            refusals: 1,
            attempts: 1,
            error: ERROR
          }
        ],
        more: false
      })
    })

    it('should list up to the limit, and say that there are more', async () => {
      const { logs } = await runOn(sut, 'list', '--limit', '2')
      expect(logs[0]).toContain('Found 2 parked messages')
      expect(logs[0]).toContain('there are more')
    })

    it('should say to check those it replays before the rest', async () => {
      const { logs } = await runOn(sut, 'replay', '--all', '--limit', '2')
      expect(logs[1]).toContain('Check that these are sent before')
    })

    it('should exit with 3 when checking', async () => {
      const { exitCode } = await runOn(sut, 'list', '--check')
      expect(exitCode).toEqual(3)
    })

    it('should only check those with the name it is given', async () => {
      const { exitCode } = await runOn(
        sut,
        'list',
        '--check',
        '--name',
        'test/other'
      )
      expect(exitCode).toEqual(0)
    })

    it('should replay those with an id, and report the ones that are not parked', async () => {
      const { exitCode, logs } = await runOn(
        sut,
        'replay',
        ...['--id', 'a', '--id', 'gone', '--id', 'a']
      )
      expect(exitCode).toEqual(0)
      expect(sut.replayed).toEqual(['a'])
      expect(logs[0]).toContain('Replaying 1 parked message')
      expect(logs[1]).toContain('Replayed 1 parked message.')
      expect(logs[1]).toContain('due now, but not sent yet')
      expect(logs[1]).toMatch(/aren't parked, or something else .*: gone$/)
    })

    it('should replay those with a name', async () => {
      await runOn(sut, 'replay', '--name', 'test/charged')
      expect(sut.replayed).toEqual(['a', 'c'])
    })

    it('should replay all up to the limit, and say that there are more', async () => {
      const { logs, errors } = await runOn(
        sut,
        'replay',
        ...['--all', '--limit', '2', '--json']
      )
      expect(sut.replayed).toEqual(['a', 'b'])
      expect(logs).toHaveLength(1)
      expect(JSON.parse(logs[0]) as StoredFailedChangeReport).toMatchObject({
        formatVersion: 1,
        source: 'stored',
        action: 'replay',
        dryRun: false,
        messages: [{ id: 'a' }, { id: 'b' }],
        changed: ['a', 'b'],
        notFound: [],
        more: true
      })
      // What it's about to do, kept off stdout
      expect(errors[0]).toContain('Replaying 2 parked messages')
    })

    it('should report one that another operator replayed first', async () => {
      const list = sut.listParkedOutgoingMessages.bind(sut)
      sut.listParkedOutgoingMessages = async query => {
        const listed = await list(query)
        await InMemoryPersistence.prototype.replayParkedOutgoingMessages.call(
          sut,
          ['a']
        )
        return listed
      }
      const { logs } = await runOn(sut, 'replay', '--all', '--json')
      expect(JSON.parse(logs[0]) as StoredFailedChangeReport).toMatchObject({
        changed: ['b', 'c'],
        notFound: ['a']
      })
    })

    it('should remove those with an id', async () => {
      const { exitCode, logs } = await runOn(sut, 'remove', '--id', 'b')
      expect(exitCode).toEqual(0)
      expect(sut.removed).toEqual(['b'])
      expect(logs[1]).toContain('Removed 1 parked message.')
    })

    it.each([
      ['removes them', []],
      ['removes them and prints JSON', ['--json']],
      ['only prints them', ['--dry-run']]
    ])('should warn about timeouts before it %s', async (_name, options) => {
      const { logs, errors } = await runOn(
        sut,
        'remove',
        ...['--id', 'b', ...options]
      )
      const [first] = errors.length ? errors : logs
      expect(first).toMatch(/^(Removing|Would remove) 1/)
      expect(first).toContain('the workflow never gets it')
    })

    it.each([
      ['replay', '--all'],
      ['remove', '--id=a']
    ])(
      'should change nothing with %s %s --dry-run',
      async (action, selection) => {
        const { exitCode, logs } = await runOn(
          sut,
          action,
          selection,
          '--dry-run'
        )
        expect(exitCode).toEqual(0)
        expect(logs).toHaveLength(1)
        expect(logs[0]).toContain('Nothing was changed')
        expect([...sut.replayed, ...sut.removed]).toEqual([])
      }
    )
  })

  describe('when an id or error has characters that control a terminal', () => {
    it('should escape them', async () => {
      const sut = new ParkedPersistence()
      await sut.park([{ id: 'a\u001b[2J' }], {
        name: 'Error',
        message: 'one\ntwo'
      })
      const { logs } = await runOn(sut, 'list')
      expect(logs[0]).toContain('a\\u001b[2J')
      expect(logs[0]).toContain('one\\u000atwo')
    })

    it('should escape those that JSON does not, without changing the text', async () => {
      const sut = new ParkedPersistence()
      const message = '\u009b2J \u202e \u2028 \u{e0041} é'
      await sut.park([{ id: 'a' }], { name: 'Error', message })
      const { logs } = await runOn(sut, 'list', '--json')
      expect(logs[0]).toContain('\\u009b2J \\u202e \\u2028 \\udb40\\udc41 é')
      const { messages } = JSON.parse(logs[0]) as StoredFailedListReport
      expect(messages[0].error.message).toEqual(message)
    })
  })

  describe('when the arguments can not be used', () => {
    const source = ['--source', 'stored']

    it.each([
      ['no action', [], 'list, replay, remove'],
      ['an unknown action', ['prune', 'bus.js', ...source], 'list, replay'],
      ['no module', ['list', ...source], 'Pass the module'],
      ['two modules', ['list', 'a.js', 'b.js', ...source], 'only one module'],
      ['no source', ['replay', 'bus.js', '--all'], '--source: stored'],
      ['another source', ['list', 'bus.js', '--source', 'x'], '--source'],
      ['a limit of 0', ['list', 'bus.js', ...source, '--limit=0'], '--limit'],
      ['nothing to replay', ['replay', 'bus.js', ...source], 'one of --id'],
      [
        'an empty name with all',
        ['replay', 'bus.js', ...source, '--all', '--name='],
        'one of --id'
      ],
      [
        'an empty name with an id',
        ['replay', 'bus.js', ...source, '--id=a', '--name='],
        'one of --id'
      ],
      [
        'two selections',
        ['replay', 'bus.js', ...source, '--all', '--name=x'],
        'one of --id'
      ],
      [
        'more to replay than allowed',
        ['replay', 'bus.js', ...source, '--all', '--limit=101'],
        '100 messages at most'
      ],
      [
        'a limit with ids to replay',
        ['replay', 'bus.js', ...source, '--id=a', '--limit=1'],
        "--limit can't be used with --id"
      ],
      [
        'more to remove than allowed',
        [
          ...['remove', 'bus.js', ...source],
          ...Array.from({ length: 101 }, (_, i) => `--id=${i}`)
        ],
        '100 messages at most'
      ],
      ['nothing to remove', ['remove', 'bus.js', ...source], '--id'],
      [
        'everything to remove',
        ['remove', 'bus.js', ...source, '--all'],
        "'--all'"
      ],
      [
        'a check of a replay',
        ['replay', 'bus.js', ...source, '--all', '--check'],
        "'--check'"
      ]
    ])('should exit with 2 for %s', async (_name, args, problem) => {
      const { exitCode, errors } = await run(args)
      expect(exitCode).toEqual(2)
      expect(errors[0].split('\n\nUsage:')[0]).toContain(problem)
    })
  })

  describe('when asked for help', () => {
    it.each([[['--help']], [['replay', '-h']]])(
      'should print its usage for %s',
      async args => {
        const { exitCode, logs } = await run(args)
        expect(exitCode).toEqual(0)
        expect(logs[0]).toContain('Usage: bus failed list')
      }
    )
  })

  describe('when it can not read parked messages', () => {
    const args = ['list', 'bus.js', '--source', 'stored']

    it('should print the error and its help, and exit with 1', async () => {
      const persistence = new ParkedPersistence()
      persistence.listParkedOutgoingMessages = undefined as never
      const { exitCode, errors } = await run(args, configure(persistence))
      expect(exitCode).toEqual(1)
      expect(errors[0]).toContain("ParkedPersistence can't park messages")
      expect(errors[0]).toContain('withPersistence()')
      expect(persistence.disposeCount).toEqual(1)
    })

    it('should ask to upgrade a bus-core without parking, and dispose the bus', async () => {
      let isDisposed = false
      const { exitCode, errors } = await run(args, {
        provision: () => undefined,
        dispose: async () => {
          isDisposed = true
        }
      })
      expect(exitCode).toEqual(1)
      expect(errors[0]).toContain('Upgrade @node-ts/bus-core')
      expect(isDisposed).toEqual(true)
    })

    it('should say what is wrong with a module that exports no bus', async () => {
      const { exitCode, errors } = await run(args, 42)
      expect(exitCode).toEqual(1)
      expect(errors[0]).toContain('bus.js')
    })
  })
})
