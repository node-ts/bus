import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { FoundSentMessages, NotFoundReason } from './find-sent-messages'

const PACKAGE_DIRECTORY = join(__dirname, '..', '..', '..')

/**
 * Finds the messages of the fixture with the built code, in a process that says it has some free memory
 */
const findWith = async (
  freeMb: number,
  isRequired: boolean,
  setup = ''
): Promise<FoundSentMessages> => {
  const script = `
    ${setup}
    process.availableMemory = () => ${freeMb} * 1024 * 1024
    const { findSentMessagesInProcess } = require('./dist/provision/sent-messages')
    findSentMessagesInProcess(
      { modulePath: 'src/service.ts', exportName: 'default', cwd: 'test/sent-messages' },
      { isRequired: ${isRequired} }
    ).then(found => console.log(JSON.stringify(found)))
  `
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['-e', script],
    { cwd: PACKAGE_DIRECTORY }
  )
  return JSON.parse(stdout) as FoundSentMessages
}

/**
 * Has a container limit of 2,000 MB, and fails with the options of the process that would be started
 */
const REPORT_HEAP = `
  process.constrainedMemory = () => 2000 * 1024 * 1024
  require('node:os').totalmem = () => 8000 * 1024 * 1024
  require('node:child_process').fork = (path, options) => {
    throw new Error(options.execArgv.join(' '))
  }
`

/**
 * Reaches the time limit at once, with a process that's stuck and ignores SIGTERM
 */
const TIME_OUT = `
  const childProcess = require('node:child_process')
  const { fork } = childProcess
  childProcess.fork = (path, options) =>
    fork('-e', ["process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], options)
  const delay = global.setTimeout
  global.setTimeout = (run, ms) => delay(run, ms === 120000 ? 500 : ms)
`

jest.setTimeout(60_000)

describe('findSentMessagesInProcess', () => {
  describe('when there is enough memory', () => {
    it('should find what the code sends', async () => {
      expect(await findWith(2_000, false)).toEqual({
        messages: [expect.objectContaining({ name: 'fixture/room-reserved' })]
      })
    })
  })

  describe('when the heap of its process is chosen', () => {
    it('should base it on what is free', async () => {
      expect(await findWith(1_000, false, REPORT_HEAP)).toHaveProperty(
        'description',
        '--max-old-space-size=840'
      )
    })

    it('should base it on the memory limit when the check is required', async () => {
      expect(await findWith(200, true, REPORT_HEAP)).toHaveProperty(
        'description',
        '--max-old-space-size=1840'
      )
    })
  })

  describe('when it takes too long', () => {
    it('should stop the process, and say that it took too long', async () => {
      expect(await findWith(2_000, false, TIME_OUT)).toEqual({
        reason: NotFoundReason.Failed,
        description: 'it took more than 120 seconds'
      })
    })
  })

  describe('when there is little memory', () => {
    it('should not start, and say why', async () => {
      expect(await findWith(200, false)).toEqual({
        reason: NotFoundReason.Failed,
        description: 'only 200 MB of memory is free, and it needs 450 MB'
      })
    })

    it('should still try when the check is required', async () => {
      expect(await findWith(200, true)).toHaveProperty('messages')
    })
  })
})
