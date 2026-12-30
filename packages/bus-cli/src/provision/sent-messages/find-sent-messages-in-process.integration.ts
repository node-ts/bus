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
  isRequired: boolean
): Promise<FoundSentMessages> => {
  const script = `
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

jest.setTimeout(60_000)

describe('findSentMessagesInProcess', () => {
  describe('when there is enough memory', () => {
    it('should find what the code sends', async () => {
      expect(await findWith(2_000, false)).toEqual({
        messages: [expect.objectContaining({ name: 'fixture/room-reserved' })]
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
