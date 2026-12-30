import { Bus, BusInstance, handlerFor, Logger, sleep } from '@node-ts/bus-core'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { messageTypes, RunTask, TaskRan } from '../test'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'

jest.setTimeout(60_000)

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'
const schemaName = 'bus_failed'

const PACKAGE_DIRECTORY = join(__dirname, '..')
const BIN = join(PACKAGE_DIRECTORY, '..', 'bus-cli', 'bus.mjs')

const SECRET = 'a-secret-value'

interface Result {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Runs the built `bus failed` in a process of its own, as an operator would
 */
const runFailed = async (action: string, ...args: string[]): Promise<Result> =>
  promisify(execFile)(
    process.execPath,
    [
      BIN,
      'failed',
      action,
      'test/parked-messages-bus.mts',
      '--source',
      'stored',
      ...args
    ],
    {
      cwd: PACKAGE_DIRECTORY,
      env: {
        ...process.env,
        TEST_POSTGRES_URL: connectionString,
        TEST_SCHEMA_NAME: schemaName
      }
    }
  ).then(
    ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => ({
      exitCode: error.code,
      stdout: error.stdout,
      stderr: error.stderr
    })
  )

const until = async (condition: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 20_000
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for the condition')
    }
    await sleep(50)
  }
}

const configureBus = (queueName: string) =>
  Bus.configure()
    .withLogger(() => Mock.ofType<Logger>().object)
    .withMessageTypes(messageTypes)
    .withTransport(
      new PostgresTransport({
        connection: { connectionString },
        schemaName,
        queueName
      })
    )
    .withAutoProvision()

describe('bus failed', () => {
  const requesterQueue = `requester-${SECRET}`
  const received: string[] = []
  const buses: BusInstance[] = []
  let admin: Pool

  const start = async (bus: BusInstance): Promise<BusInstance> => {
    buses.push(bus)
    await bus.initialize()
    await bus.start()
    return bus
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString })
    await admin.query(`drop schema if exists "${schemaName}" cascade`)
  })

  afterAll(async () => {
    for (const bus of buses) {
      await bus.dispose()
    }
    await admin.query(`drop schema if exists "${schemaName}" cascade`)
    await admin.end()
  })

  describe('when replies are refused because the queue of their requester is missing', () => {
    let listed: Result
    let checked: Result
    let removed: Result
    let replayed: Result
    let checkedAfter: Result

    beforeAll(async () => {
      const service = await start(
        configureBus('service')
          .withPersistence(
            new PostgresPersistence({
              connection: { connectionString },
              schemaName
            })
          )
          .withOutbox()
          .withDelayedDelivery({ parkAfterRefusals: 1 })
          .withHandler(
            handlerFor(RunTask, async ({ value }, _attributes, ctx) =>
              ctx.reply(new TaskRan(SECRET), {
                messageId: value,
                attributes: { secret: SECRET }
              })
            )
          )
          .build()
      )
      for (const value of ['reply-1', 'reply-2']) {
        await service.send(new RunTask(value), {
          replyTo: requesterQueue,
          stickyAttributes: { secret: SECRET }
        })
      }
      await until(async () => (await service.listParkedMessages()).length === 2)

      listed = await runFailed('list')
      checked = await runFailed('list', '--json', '--check')
      removed = await runFailed('remove', '--id', 'reply-2')

      // The requester is deployed, so its queue is there
      await start(
        configureBus(requesterQueue)
          .withHandler(
            handlerFor(TaskRan, (_message, { messageId }) => {
              received.push(messageId!)
            })
          )
          .build()
      )
      replayed = await runFailed('replay', '--all')
      await until(() => received.length > 0)
      checkedAfter = await runFailed('list', '--check')
    })

    it('should list them with their error', () => {
      expect(listed.exitCode).toEqual(0)
      expect(listed.stdout).toContain('Found 2 parked messages')
      expect(listed.stdout).toContain(
        'EndpointNotFound: PostgresTransport found no queue'
      )
    })

    it('should exit with 3 when checking for them', () => {
      expect(checked.exitCode).toEqual(3)
      expect(JSON.parse(checked.stdout)).toMatchObject({
        formatVersion: 1,
        source: 'stored',
        messages: [{ id: 'reply-1', kind: 'reply' }, { id: 'reply-2' }]
      })
    })

    it('should remove the one it is told to', () => {
      expect(removed.exitCode).toEqual(0)
      expect(removed.stdout).toContain('Removed 1 parked message')
    })

    it('should replay the other, which is then sent', () => {
      expect(replayed.exitCode).toEqual(0)
      expect(replayed.stdout).toContain('Replayed 1 parked message')
      expect(received).toEqual(['reply-1'])
      expect(checkedAfter.exitCode).toEqual(0)
    })

    it('should never print a body, attribute or address', () => {
      const printed = [listed, checked, removed, replayed]
        .map(({ stdout, stderr }) => stdout + stderr)
        .join()
      expect(printed).not.toContain(SECRET)
    })
  })

  describe('when the schema is not provisioned', () => {
    let result: Result

    beforeAll(async () => {
      for (const bus of buses.splice(0)) {
        await bus.dispose()
      }
      await admin.query(`drop schema "${schemaName}" cascade`)
      result = await runFailed('list')
    })

    it('should exit with 1 and say what to run', () => {
      expect(result.exitCode).toEqual(1)
      expect(result.stderr).toContain('Postgres table')
      expect(result.stderr).toContain('bus provision')
    })
  })
})
