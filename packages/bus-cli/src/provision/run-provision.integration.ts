import { execFile } from 'node:child_process'
import { cpSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ProvisionReport } from './provision-report'

const PACKAGE_DIRECTORY = join(__dirname, '..', '..')
const BIN = join(PACKAGE_DIRECTORY, 'bus.mjs')

/**
 * Runs the built `bus` command in a process of its own, as a deploy pipeline would
 */
const runBus = async (
  ...args: string[]
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [BIN, ...args],
      { cwd: PACKAGE_DIRECTORY }
    )
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    const { code, stdout, stderr } = error as {
      code: number
      stdout: string
      stderr: string
    }
    return { exitCode: code, stdout, stderr }
  }
}

jest.setTimeout(30_000)

describe('bus provision', () => {
  describe('when given a TypeScript module that exports a bus configuration', () => {
    let exitCode: number
    let report: ProvisionReport

    beforeAll(async () => {
      const result = await runBus(
        'provision',
        'test/provision/bus.ts',
        '--dry-run',
        '--json',
        '--permissions'
      )
      exitCode = result.exitCode
      report = JSON.parse(result.stdout) as ProvisionReport
    })

    it('should succeed', () => {
      expect(exitCode).toEqual(0)
    })

    it('should print the plan of its transport', () => {
      expect(report).toEqual({
        formatVersion: 1,
        dryRun: true,
        adapters: [
          {
            adapter: 'ProvisionedQueue',
            resources: [{ type: 'topic', name: 'fixture/order-placed' }],
            runtimePermissions: { format: 'list', document: ['publish'] }
          }
        ],
        unknownSentMessages: []
      })
    })
  })

  describe('when given a named export that is an async function', () => {
    let exitCode: number
    let stdout: string

    beforeAll(async () => {
      ;({ exitCode, stdout } = await runBus(
        'provision',
        'test/provision/bus.ts',
        '--export',
        'createBusConfiguration'
      ))
    })

    it('should provision the bus it returns', () => {
      expect(exitCode).toEqual(0)
      expect(stdout).toContain('Provisioned the bus in test/provision/bus.ts.')
      expect(stdout).toContain('topic  fixture/order-placed')
    })
  })

  describe('when given an export that returns a built bus and leaves a handle open', () => {
    let exitCode: number
    let stdout: string

    beforeAll(async () => {
      ;({ exitCode, stdout } = await runBus(
        'provision',
        'test/provision/bus.ts',
        '--export',
        'createBuiltBus'
      ))
    })

    it('should provision the bus and exit', () => {
      expect(exitCode).toEqual(0)
      expect(stdout).toContain('topic  fixture/order-placed')
    })
  })

  describe('when the default export is compiled to CommonJS', () => {
    it.each([
      ['provision'],
      ['prune'],
      ['failed', 'list', '--source', 'stored']
    ])('should load it for bus %s', async (...command) => {
      const { exitCode, stderr } = await runBus(
        ...command,
        'test/provision/compiled-to-commonjs.cjs'
      )
      expect(stderr).not.toContain("isn't a bus configuration")
      expect(exitCode).toEqual(0)
    })
  })

  describe('when the export is not a bus configuration', () => {
    let exitCode: number
    let stderr: string

    beforeAll(async () => {
      ;({ exitCode, stderr } = await runBus(
        'provision',
        'test/provision/bus.ts',
        '--export',
        'notABus'
      ))
    })

    it('should fail, saying what to export', () => {
      expect(exitCode).toEqual(1)
      expect(stderr).toContain(
        "The notABus export of test/provision/bus.ts isn't a bus configuration"
      )
    })
  })

  describe('when the compiled module sends a message its bus was not told about', () => {
    // Inside the package, so that @node-ts/bus-core resolves
    const service = join(PACKAGE_DIRECTORY, 'tmp', 'sent-messages')
    const module = 'tmp/sent-messages/dist/service.js'

    beforeAll(async () => {
      rmSync(service, { recursive: true, force: true })
      cpSync(join(PACKAGE_DIRECTORY, 'test/sent-messages'), service, {
        recursive: true
      })
      await promisify(execFile)(process.execPath, [
        require.resolve('typescript/lib/tsc.js'),
        '--project',
        service
      ])
    })

    afterAll(() => rmSync(service, { recursive: true, force: true }))

    it('should warn on stderr, with where the source sends it, and provision', async () => {
      const { exitCode, stdout, stderr } = await runBus('provision', module)
      expect(stderr).toContain(
        'fixture/room-reserved  tmp/sent-messages/src/service.ts:'
      )
      expect(stdout).toContain('Provisioned the bus')
      expect(exitCode).toEqual(0)
    })

    it('should exit with 3 with --strict', async () => {
      const { exitCode, stdout } = await runBus(
        'provision',
        module,
        '--strict',
        '--dry-run'
      )
      expect(stdout).toEqual('')
      expect(exitCode).toEqual(3)
    })

    it('should report it as JSON, with only the report on stdout', async () => {
      const { stdout } = await runBus('provision', module, '--json')
      expect(
        (JSON.parse(stdout) as ProvisionReport).unknownSentMessages
      ).toEqual([
        {
          name: 'fixture/room-reserved',
          sentAt: [
            expect.stringMatching(/^tmp\/sent-messages\/src\/service\.ts:\d+$/)
          ]
        }
      ])
    })

    it('should not read the source with --no-sent-message-check', async () => {
      const { exitCode, stderr } = await runBus(
        'provision',
        module,
        '--no-sent-message-check'
      )
      expect(stderr).not.toContain('fixture/room-reserved')
      expect(exitCode).toEqual(0)
    })

    describe('and only the compiled code is there', () => {
      beforeAll(() => {
        rmSync(join(service, 'src'), { recursive: true })
        rmSync(join(service, 'tsconfig.json'))
      })

      it('should provision without a warning', async () => {
        const { exitCode, stderr } = await runBus('provision', module)
        // The bus' own warning, that it was told nothing, doesn't need the source
        expect(stderr).not.toContain('fixture/room-reserved')
        expect(exitCode).toEqual(0)
      })

      it('should exit with 1 with --strict', async () => {
        const { exitCode, stderr } = await runBus(
          'provision',
          module,
          '--strict'
        )
        expect(stderr).toContain("wasn't found")
        expect(exitCode).toEqual(1)
      })
    })
  })
})
