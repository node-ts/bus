import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { explainError } from './explain-error'

const explanation = { summary: 'Check the setting', help: 'Read the docs' }
const explain = (error: unknown) => explainError(error, () => explanation)

/**
 * What Node.js throws when each address of a host refuses the connection, as both of localhost's do
 */
const refusedByEachAddress = async (): Promise<unknown> =>
  new Promise(resolve =>
    connect({
      host: 'localhost',
      port: 1,
      autoSelectFamily: true,
      lookup: (_host, _options, callback) =>
        callback(null, [
          { address: '127.0.0.1', family: 4 },
          { address: '127.0.0.2', family: 4 }
        ])
    }).on('error', resolve)
  )

describe('explainError', () => {
  describe('when an error is explained twice', () => {
    const error = Object.assign(new TypeError('Failed for $& reasons'), {
      code: 'E_FAILED'
    })

    beforeAll(() => {
      explain(error)
      explain(error)
      explainError(error, () => ({ summary: 'Another adapter', help: '' }))
    })

    it('should put the explanation on it once', () => {
      expect(error).toMatchObject({
        name: 'TypeError',
        message: 'Check the setting: Failed for $& reasons',
        code: 'E_FAILED',
        help: 'Read the docs'
      })
    })

    it('should start its stack with the new message', () => {
      expect(error.stack).toMatch(
        /^TypeError: Check the setting: Failed for \$& reasons\n +at .*explain-error\.spec\.ts/
      )
    })
  })

  describe('when every address of a host refuses the connection', () => {
    let error: unknown

    beforeAll(async () => {
      error = await refusedByEachAddress()
      explain(error)
    })

    it('should say why each did', () => {
      expect(error).toMatchObject({
        message:
          'Check the setting: connect ECONNREFUSED 127.0.0.1:1; connect ECONNREFUSED 127.0.0.2:1',
        code: 'ECONNREFUSED',
        errors: [{ address: '127.0.0.1' }, { address: '127.0.0.2' }]
      })
    })

    it('should start its stack with the new message', () => {
      expect((error as Error).stack).toMatch(
        /^AggregateError(?: \[ECONNREFUSED\])?: Check the setting: connect .*\n +at /
      )
    })
  })

  describe('when an error has a code but no message', () => {
    it('should use the code', () => {
      const error = Object.assign(new Error(), { code: 'E_FAILED' })
      explain(error)
      expect(error.message).toEqual('Check the setting: E_FAILED')
    })
  })

  describe('when an error does not accept new properties', () => {
    it('should put the explanation on it once', () => {
      const error = Object.preventExtensions(new Error('Failed'))
      explain(error)
      explain(error)
      expect(error.message).toEqual('Check the setting: Failed')
    })
  })

  describe('when an error is frozen', () => {
    it('should leave it as it is', () => {
      const error = Object.freeze(new Error('Failed'))
      const { stack } = error
      explain(error)
      expect(error.message).toEqual('Failed')
      expect(error.stack).toEqual(stack)
      expect(error).not.toHaveProperty('help')
    })
  })

  describe('when the explanation cannot be made', () => {
    it('should leave the error as it is', () => {
      const error = new Error('Failed')
      explainError(error, () => {
        throw new Error('Not explained')
      })
      expect(error.message).toEqual('Failed')
    })
  })

  describe.each([
    ['a text', 'Failed'],
    ['undefined', undefined],
    ['null', null],
    ['an object', Object.freeze({ message: 'Failed' })],
    ['a revoked proxy', revokedProxy()]
  ])('when what was thrown is %s', (_, thrown) => {
    it('should not throw', () => {
      expect(() => explain(thrown)).not.toThrow()
    })
  })

  describe('when bus-postgres explains an error', () => {
    it('should do the same', () => {
      const [ours, theirs] = ['bus-rabbitmq', 'bus-postgres'].map(name =>
        readFileSync(
          join(__dirname, '..', '..', name, 'src', 'explain-error.ts'),
          'utf8'
        )
      )
      expect(theirs).toEqual(ours)
    })
  })
})

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(new Error('Failed'), {})
  revoke()
  return proxy
}
