import {
  Bus,
  createMessageFailure,
  EndpointNotFound,
  InMemoryPersistence,
  InMemoryQueue,
  Logger,
  toFailureHeader,
  TransportDeadLetter,
  TransportDeadLetters,
  TransportReadDeadLettersOptions
} from '@node-ts/bus-core'
import { Mock } from 'typemoq'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import {
  DeadLetterChangeReport,
  DeadLetterListReport
} from './dead-letter-report'
import { runFailed } from './run-failed'

const SECRET = 'a-secret-value'
const ERROR_TEXT = 'Card 4111 was refused'
const FAILED_AT = '2026-01-02T03:04:05.000Z'

class CapturedOutput implements CommandOutput {
  readonly logs: string[] = []
  readonly errors: string[] = []
  onError: (message: string) => void = () => undefined

  log(message: string): void {
    this.logs.push(message)
  }

  error(message: string): void {
    this.errors.push(message)
    this.onError(message)
  }
}

/**
 * Makes a dead letter that has a secret in everything that must not be shown
 */
const deadLetterOf = (
  id: string,
  {
    messageId = `message-${id}`,
    name = 'test/charge',
    endpoint = 'billing',
    failedAt = FAILED_AT,
    errorName = 'TypeError'
  } = {}
): TransportDeadLetter => {
  const error = new Error(ERROR_TEXT)
  error.name = errorName
  error.stack = SECRET
  return {
    id,
    messageId,
    failureHeader: toFailureHeader({
      ...createMessageFailure(error, {
        endpoint,
        failedAttempts: 3,
        messageId
      }),
      failedAt
    }),
    body: JSON.stringify({ $name: name, card: SECRET }),
    raw: SECRET
  }
}

/**
 * The dead letters of a broker, and what's done with them
 */
class TestBroker {
  readonly replayed: string[] = []
  isIncomplete = false
  releases = 0
  onReplay: (id: string) => void = () => undefined

  constructor(readonly stored: TransportDeadLetter[] = []) {}
}

/**
 * An in-memory queue with the dead letters of a broker, which every run of the command has one of
 */
class TestQueue extends InMemoryQueue {
  constructor(private readonly broker: TestBroker) {
    super({ receiveTimeoutMs: 10, endpointName: 'billing' })
  }

  override readonly deadLetters: TransportDeadLetters = {
    read: options => this.read(options),
    replay: async deadLetter => {
      this.broker.onReplay(deadLetter.id)
      this.broker.replayed.push(deadLetter.id)
      return this.take(deadLetter)
    },
    remove: async deadLetter => this.take(deadLetter)
  }

  private async *read({
    onIncomplete
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    try {
      yield* [...this.broker.stored]
    } finally {
      this.broker.releases++
      if (this.broker.isIncomplete) {
        onIncomplete?.()
      }
    }
  }

  private take({ id }: TransportDeadLetter): boolean {
    const { stored } = this.broker
    const index = stored.findIndex(deadLetter => deadLetter.id === id)
    if (index < 0) {
      return false
    }
    stored.splice(index, 1)
    return true
  }
}

class UnusedPersistence extends InMemoryPersistence {
  isUsed = false

  override async initialize(): Promise<void> {
    this.isUsed = true
  }
}

describe('runFailed', () => {
  const run = async (exported: unknown, args: string[]) => {
    const output = new CapturedOutput()
    const [action, ...options] = args
    const exitCode = await runFailed(
      [action, 'bus.js', '--source', 'dead-letters', ...options],
      output,
      '/app',
      async () => ({ default: exported })
    )
    return {
      exitCode,
      ...output,
      text: [...output.logs, ...output.errors].join('\n')
    }
  }

  const runOn = async (broker: TestBroker, ...args: string[]) =>
    run(
      Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(new TestQueue(broker)),
      args
    )

  describe('when a service has dead letters', () => {
    let sut: TestBroker

    beforeEach(() => {
      sut = new TestBroker([
        deadLetterOf('a'),
        deadLetterOf('b', {
          name: 'test/refund',
          failedAt: '2026-01-03T00:00:00.000Z'
        }),
        deadLetterOf('c', { endpoint: 'shipping' }),
        { ...deadLetterOf('d'), failureHeader: undefined }
      ])
    })

    it('should list its own with their errors, and count the others', async () => {
      const { exitCode, logs, text } = await runOn(sut, 'list')
      expect(exitCode).toEqual(0)
      expect(logs).toEqual([
        `Found 2 dead letters of billing:

  a  test/charge
    Failed ${FAILED_AT} after 3 attempts, messageId message-a
    TypeError: ${ERROR_TEXT}

  b  test/refund
    Failed 2026-01-03T00:00:00.000Z after 3 attempts, messageId message-b
    TypeError: ${ERROR_TEXT}

Left alone: 1 of shipping, 1 that doesn't say whose it is`
      ])
      expect(text).not.toContain(SECRET)
    })

    it('should leave the text of errors out of the JSON', async () => {
      const { logs, errors, text } = await runOn(
        sut,
        'list',
        '--json',
        '--id',
        'a'
      )
      expect(JSON.parse(logs[0]) as DeadLetterListReport).toEqual({
        formatVersion: 1,
        source: 'dead-letters',
        endpoint: 'billing',
        messages: [
          {
            id: 'a',
            messageId: 'message-a',
            messageName: 'test/charge',
            failedAt: FAILED_AT,
            failedAttempts: 3,
            error: { name: 'TypeError' }
          }
        ],
        more: false,
        incomplete: false,
        others: []
      })
      expect(errors.join()).toContain('--errors')
      expect(text).not.toContain(ERROR_TEXT)
      expect(text).not.toContain(SECRET)
    })

    it('should have the text of errors in the JSON with --errors', async () => {
      const { logs, errors } = await runOn(sut, 'list', '--json', '--errors')
      const { messages } = JSON.parse(logs[0]) as DeadLetterListReport
      expect(messages[0].error).toEqual({
        name: 'TypeError',
        message: ERROR_TEXT
      })
      expect(errors).toEqual([])
    })

    it('should list those with a name that failed in a time', async () => {
      const idsOf = async (...options: string[]) => {
        const { logs } = await runOn(sut, 'list', '--json', ...options)
        return (JSON.parse(logs[0]) as DeadLetterListReport).messages.map(
          ({ id }) => id
        )
      }
      expect(await idsOf('--name', 'test/charge')).toEqual(['a'])
      expect(await idsOf('--failed-after', '2026-01-03')).toEqual(['b'])
      expect(
        await idsOf('--failed-before', '2026-01-02T05:04:06+02:00')
      ).toEqual(['a'])
    })

    it('should exit with 3 when checking', async () => {
      expect((await runOn(sut, 'list', '--check')).exitCode).toEqual(3)
    })

    it('should replay those that match, printing each before it is changed', async () => {
      const { exitCode, logs } = await runOn(sut, 'replay', '--all')
      expect(exitCode).toEqual(0)
      expect(sut.replayed).toEqual(['a', 'b'])
      expect(logs[0]).toContain('Replaying 2 dead letters of billing:')
      expect(logs.slice(1, 3)).toEqual(['Replaying a', 'Replaying b'])
      expect(logs.at(-1)).toContain(
        'Replayed 2 dead letters. They are in the queue billing'
      )
      expect(sut.stored.map(({ id }) => id)).toEqual(['c', 'd'])
    })

    it('should replay those that failed in a time', async () => {
      await runOn(
        sut,
        'replay',
        '--failed-after',
        '2026-01-03',
        '--name',
        'test/refund'
      )
      expect(sut.replayed).toEqual(['b'])
    })

    it('should say that there are more than the limit', async () => {
      const { logs } = await runOn(sut, 'replay', '--all', '--limit', '1')
      expect(sut.replayed).toEqual(['a'])
      expect(logs.at(-1)).toContain(
        'There are more dead letters. Check that these'
      )
    })

    it('should only have a report on stdout with --json', async () => {
      const { logs, errors, text } = await runOn(
        sut,
        'replay',
        '--json',
        '--id',
        'message-a',
        '--id',
        'c',
        '--id',
        'gone'
      )
      expect(logs).toHaveLength(1)
      expect(JSON.parse(logs[0]) as DeadLetterChangeReport).toMatchObject({
        action: 'replay',
        dryRun: false,
        changed: ['a'],
        notFound: ['c', 'gone'],
        others: [{ endpoint: 'shipping', count: 1 }, { count: 1 }]
      })
      expect(errors).toContain('Replaying a')
      expect(text).not.toContain(ERROR_TEXT)
      expect(text).not.toContain(SECRET)
    })

    it('should change nothing in a dry run', async () => {
      for (const action of ['replay', 'remove']) {
        const { exitCode, logs } = await runOn(
          sut,
          action,
          '--id',
          'a',
          '--dry-run'
        )
        expect(exitCode).toEqual(0)
        expect(logs[0]).toContain(
          `Would ${action} 1 dead letter of billing. Nothing was changed.`
        )
      }
      expect(sut.stored).toHaveLength(4)
    })

    it('should remove those with the ids', async () => {
      const { logs } = await runOn(sut, 'remove', '--id', 'b')
      expect(logs.at(-1)).toEqual('Removed 1 dead letter.')
      expect(sut.replayed).toEqual([])
      expect(sut.stored.map(({ id }) => id)).toEqual(['a', 'c', 'd'])
    })

    it('should refuse a messageId that several have, and name their ids', async () => {
      sut.stored.push(deadLetterOf('e', { messageId: 'message-a' }))
      const { exitCode, logs, errors } = await runOn(
        sut,
        'replay',
        '--id',
        'message-a'
      )
      expect(exitCode).toEqual(1)
      expect(logs).toEqual([])
      expect(errors[0]).toContain('2 dead letters have the messageId message-a')
      expect(errors[0]).toContain('a, e')
      expect(sut.replayed).toEqual([])
    })

    it('should escape what a sender wrote', async () => {
      sut.stored.push(
        deadLetterOf('f', {
          messageId: '\u001b[2J',
          name: '\u202etest',
          errorName: 'a\nb'
        }),
        deadLetterOf('g', { endpoint: '\u001b[1A' })
      )
      const { logs } = await runOn(sut, 'list')
      expect(logs[0]).toContain('\\u001b[2J')
      expect(logs[0]).toContain('\\u202etest')
      expect(logs[0]).toContain('a\\u000ab')
      expect(logs[0]).toContain('1 of \\u001b[1A')
    })

    it('should say what is done and what is in doubt when it fails part way', async () => {
      sut.onReplay = id => {
        if (id === 'b') {
          throw new Error('Connection lost')
        }
      }
      const text = await runOn(sut, 'replay', '--all')
      expect(text.exitCode).toEqual(1)
      expect(text.logs).toContain('Replaying a')
      expect(text.logs.at(-1)).toContain('Replayed 1 dead letter.')
      expect(text.logs.at(-1)).toContain('In doubt: b.')
      expect(text.errors.join()).toContain('Connection lost')

      const json = await runOn(sut, 'replay', '--all', '--json')
      expect(json.exitCode).toEqual(1)
      expect(JSON.parse(json.logs[0])).toMatchObject({
        changed: [],
        inDoubt: 'b',
        notFound: []
      })
    })

    it('should fail when the queue of the service is gone', async () => {
      sut.onReplay = () => {
        throw new EndpointNotFound('TestQueue')
      }
      const { exitCode, errors } = await runOn(sut, 'replay', '--all')
      expect(exitCode).toEqual(1)
      expect(errors[0]).toContain('Could not replay dead letters')
      expect(errors[0]).toContain('billing')
    })

    it.each(['SIGINT', 'SIGTERM'] as const)(
      'should finish the one in hand on %s, and leave the rest',
      async signal => {
        const listeners = process.listenerCount(signal)
        sut.onReplay = () => process.emit(signal)
        const { exitCode, logs } = await runOn(sut, 'replay', '--all')
        expect(exitCode).toEqual(1)
        expect(sut.replayed).toEqual(['a'])
        expect(logs.at(-1)).toContain('Replayed 1 dead letter.')
        expect(logs.at(-1)).toContain('Stopped before the other 1')
        expect(sut.releases).toEqual(2)
        expect(process.listenerCount(signal)).toEqual(listeners)
      }
    )

    it('should use neither the persistence nor receive messages', async () => {
      const persistence = new UnusedPersistence()
      const { exitCode } = await run(
        Bus.configure()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withTransport(new TestQueue(sut))
          .withPersistence(persistence),
        ['list']
      )
      expect(exitCode).toEqual(0)
      expect(persistence.isUsed).toEqual(false)
    })
  })

  describe('when it finds none', () => {
    it('should say so, and exit with 0 when checking', async () => {
      const { exitCode, logs } = await runOn(
        new TestBroker(),
        'list',
        '--check'
      )
      expect(exitCode).toEqual(0)
      expect(logs).toEqual(['Found no dead letters of billing.'])
    })

    it('should not take that for none when someone else may hold them', async () => {
      const sut = new TestBroker()
      sut.isIncomplete = true
      const { exitCode, logs } = await runOn(sut, 'list', '--check')
      expect(exitCode).toEqual(1)
      expect(logs[0]).toContain('There may be more')
      expect((await runOn(sut, 'list')).exitCode).toEqual(1)
    })
  })

  describe('when someone else may hold some', () => {
    let sut: TestBroker

    beforeEach(() => {
      sut = new TestBroker([deadLetterOf('a'), deadLetterOf('b')])
      sut.isIncomplete = true
    })

    it('should not say that what it did not find is gone', async () => {
      for (const action of ['replay', 'remove']) {
        const { exitCode, logs } = await runOn(
          sut,
          action,
          '--id',
          action === 'replay' ? 'a' : 'b',
          '--id',
          'held'
        )
        expect(exitCode).toEqual(1)
        expect(logs.at(-1)).toContain('Not found, so not changed')
        expect(logs.at(-1)).toContain('held')
        expect(logs.at(-1)).not.toContain('gone or')
        expect(logs.at(-1)).toContain('There may be more')
      }
      expect(sut.stored).toEqual([])
    })

    it('should not say so in a dry run, or when it found nothing', async () => {
      for (const options of [['--dry-run'], []]) {
        const { exitCode, logs } = await runOn(
          sut,
          'replay',
          '--id',
          'held',
          ...options
        )
        expect(exitCode).toEqual(1)
        expect(logs.at(-1)).toContain('Not found, so not changed')
      }
    })

    it('should exit with 1 once it replayed all that it saw', async () => {
      const { exitCode, logs } = await runOn(sut, 'replay', '--all', '--json')
      expect(exitCode).toEqual(1)
      expect(JSON.parse(logs[0])).toMatchObject({
        changed: ['a', 'b'],
        notFound: [],
        incomplete: true
      })
    })

    it('should exit with 0 when it found each id', async () => {
      expect((await runOn(sut, 'list', '--id', 'a')).exitCode).toEqual(0)
      expect((await runOn(sut, 'replay', '--id', 'a')).exitCode).toEqual(0)
    })

    it('should exit with 3 when checking and it saw some', async () => {
      expect((await runOn(sut, 'list', '--check')).exitCode).toEqual(3)
    })
  })

  describe('when what it was given is gone', () => {
    it('should say so, and exit with 0', async () => {
      const { exitCode, logs } = await runOn(
        new TestBroker([deadLetterOf('a')]),
        'replay',
        '--id',
        'a',
        '--id',
        'gone'
      )
      expect(exitCode).toEqual(0)
      expect(logs.at(-1)).toContain(
        "Not changed, since they're gone or aren't of this service: gone"
      )
    })
  })

  describe('when nobody reads what it prints any more', () => {
    it('should stop after the one in hand, and tell the rest on stderr', async () => {
      const listeners = process.stdout.listenerCount('error')
      const sut = new TestBroker([deadLetterOf('a'), deadLetterOf('b')])
      sut.onReplay = () =>
        process.stdout.emit(
          'error',
          Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
        )
      const { exitCode, logs, errors } = await runOn(sut, 'replay', '--all')
      expect(exitCode).toEqual(1)
      expect(sut.replayed).toEqual(['a'])
      expect(logs.at(-1)).toEqual('Replaying a')
      expect(errors.at(-1)).toContain('Replayed 1 dead letter.')
      expect(errors.at(-1)).toContain('Stopped before the other 1')
      expect(process.stdout.listenerCount('error')).toEqual(listeners)
    })
  })

  describe('when there are very many', () => {
    it('should replay each given id, also over the usual limit, and count what a list leaves out', async () => {
      const ids = Array.from({ length: 150 }, (_, i) => `id-${i}`)
      const sut = new TestBroker(ids.map(id => deadLetterOf(id)))
      const listed = await runOn(sut, 'list', '--json')
      expect(JSON.parse(listed.logs[0])).toMatchObject({ more: true })
      const { exitCode } = await runOn(
        sut,
        'replay',
        ...ids.flatMap(id => ['--id', id])
      )
      expect(exitCode).toEqual(0)
      expect(sut.replayed).toEqual(ids)
    })

    it('should only name the 20 services with the most', async () => {
      const sut = new TestBroker(
        Array.from({ length: 25 }, (_, i) =>
          Array.from({ length: i < 20 ? 2 : 1 }, (_value, j) =>
            deadLetterOf(`${i}-${j}`, { endpoint: `service-${i}` })
          )
        ).flat()
      )
      const { logs } = await runOn(sut, 'list')
      expect(logs[0].match(/ of service-/g)).toHaveLength(20)
      expect(logs[0]).toContain(', 5 of other services')
    })
  })

  describe('when several dead letters are the same', () => {
    it('should replay one, and say that there are others', async () => {
      const sut = new TestBroker([deadLetterOf('a'), deadLetterOf('a')])
      const { logs } = await runOn(sut, 'replay', '--all')
      expect(sut.replayed).toEqual(['a'])
      expect(logs.at(-1)).toContain('Several dead letters are the same')
      expect(logs.at(-1)).not.toContain('Stopped before')
    })
  })

  describe('when the bus or its transport cannot do it', () => {
    it('should say to upgrade bus-core', async () => {
      const { exitCode, errors } = await run(
        { provision: () => undefined, dispose: () => undefined },
        ['list']
      )
      expect(exitCode).toEqual(1)
      expect(errors[0]).toContain('Upgrade @node-ts/bus-core')
    })

    it('should name the transport', async () => {
      const { exitCode, errors } = await run(
        Bus.configure()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withTransport(
            Object.assign(new TestQueue(new TestBroker()), {
              deadLetters: undefined
            }) as unknown as InMemoryQueue
          ),
        ['list']
      )
      expect(exitCode).toEqual(1)
      expect(errors[0]).toContain("TestQueue can't list or replay dead letters")
      expect(errors[0]).toContain('dead-letters#azure-service-bus')
    })
  })

  describe('when the options cannot be used', () => {
    it.each([
      [['replay'], '--id, with --all, or with any of'],
      [['replay', '--all', '--name', 'a'], '--id, with --all, or with any of'],
      [
        ['replay', '--id', 'a', '--failed-after', '2026-01-01'],
        '--id, with --all, or'
      ],
      [
        ['replay', '--all', '--limit', '1001'],
        'Pass 1000 messages at most to replay'
      ],
      [['remove'], 'Pass the messages to remove with --id'],
      [['remove', '--id', 'a', '--all'], "Unknown option '--all'"],
      [['list', '--failed-after', '2026-02-31'], '--failed-after takes a date'],
      [['list', '--failed-before', '2026-01-01T10:00'], 'a time with its zone'],
      [['list', '--failed-before', 'yesterday'], '--failed-before takes a date']
    ])('should refuse %p', async (args, problem) => {
      const sut = new TestBroker()
      const { exitCode, errors } = await runOn(sut, ...args)
      expect(exitCode).toEqual(2)
      expect(errors[0]).toContain(problem)
      expect(errors[0]).toContain('Usage: bus failed')
      expect(sut.releases).toEqual(0)
    })
  })
})
