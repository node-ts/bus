import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from './cli'
import { Terminal } from './terminal'

const BIN = join(__dirname, '..', 'bin.mjs')

/**
 * A terminal with someone at it who gives these answers in turn, then presses Ctrl+C
 */
const terminalAnswering = (
  ...answers: string[]
): Terminal & { output: string } => ({
  isInteractive: true,
  output: '',
  log(message) {
    this.output += `${message}\n`
  },
  error(message) {
    this.output += `${message}\n`
  },
  async ask(question) {
    this.output += question
    return answers.shift()
  }
})

describe('runCli', () => {
  let cwd: string
  const read = (path: string) => readFileSync(join(cwd, path), 'utf8')

  const expectNoPlaceholders = (app: string) => {
    const files = readdirSync(join(cwd, app), {
      recursive: true,
      withFileTypes: true
    }).filter(entry => entry.isFile())
    for (const { parentPath, name } of files) {
      expect(readFileSync(join(parentPath, name), 'utf8')).not.toMatch(
        /\{\{|my-service|^ *# (services|environment|depends_on|app)$/m
      )
    }
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'create-bus-app-'))
  })

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  describe('when run without a terminal', () => {
    // The built command, as npm runs it
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' })

    describe('with a directory, transport and persistence', () => {
      let result: ReturnType<typeof run>

      beforeEach(() => {
        result = run('apps/hotel', '-t', 'rabbitmq', '--persistence=postgres')
      })

      it('should create the app, named after its directory', () => {
        expect(result.status).toEqual(0)
        expect(readdirSync(join(cwd, 'apps/hotel')).sort()).toEqual([
          '.dockerignore',
          '.env',
          '.gitignore',
          'AGENTS.md',
          'Dockerfile',
          'README.md',
          'compose.yaml',
          'package.json',
          'src',
          'tsconfig.json'
        ])
        expect(JSON.parse(read('apps/hotel/package.json')).name).toEqual(
          'hotel'
        )
        expect(read('apps/hotel/src/messages.ts')).toContain(
          "'hotel/reserve-room'"
        )
      })

      it('should only depend on the packages it uses', () => {
        const { dependencies } = JSON.parse(read('apps/hotel/package.json'))
        expect(Object.keys(dependencies)).toEqual([
          '@node-ts/bus-core',
          '@node-ts/bus-messages',
          '@node-ts/bus-postgres',
          '@node-ts/bus-rabbitmq'
        ])
      })

      it('should connect to localhost on the machine, and to the services in containers', () => {
        expect(read('apps/hotel/.env')).toContain(
          'RABBITMQ_URL=amqp://guest:guest@localhost:5672\n'
        )
        expect(read('apps/hotel/compose.yaml')).toContain(
          "RABBITMQ_URL: 'amqp://guest:guest@rabbitmq:5672'\n"
        )
      })

      it('should keep secrets out of git and the image', () => {
        expect(read('apps/hotel/.env').split('\n')[0]).toContain(
          'Put secrets in .env.local'
        )
        for (const file of ['.gitignore', '.dockerignore']) {
          expect(read(`apps/hotel/${file}`).split('\n')).toContain('.env.local')
        }
      })

      it('should leave no placeholders', () => {
        expectNoPlaceholders('apps/hotel')
      })

      it('should end with the commands that run it', () => {
        expect(result.stdout).toContain(
          [
            '  cd apps/hotel',
            '  npm install',
            '  docker compose up -d --wait rabbitmq postgres',
            '  npm run provision',
            '  npm run dev',
            '',
            'Then, in another terminal, send it a command:',
            '',
            '  npm run send'
          ].join('\n')
        )
      })
    })

    describe.each(['none', 'nestjs'])(
      'with Redis as the transport and %s as the framework',
      framework => {
        beforeEach(() => {
          run('hotel', '-f', framework, '-t', 'redis', '-p', 'postgres')
        })

        it('should depend on the Redis client, which yarn needs listed', () => {
          const { dependencies } = JSON.parse(read('hotel/package.json'))
          expect(dependencies.redis).toBeDefined()
        })
      }
    )

    describe.each(['none', 'nestjs'])(
      'with Google Cloud Pub/Sub as the transport and %s as the framework',
      framework => {
        beforeEach(() => {
          run('hotel', '-f', framework, '-t', 'google-pubsub', '-p', 'postgres')
        })

        it('should use the emulator, on the machine and in containers', () => {
          expect(read('hotel/.env')).toContain(
            'PUBSUB_EMULATOR_HOST=localhost:8085\nGOOGLE_CLOUD_PROJECT=local-project\n'
          )
          expect(read('hotel/compose.yaml')).toContain(
            "PUBSUB_EMULATOR_HOST: 'pubsub:8085'\n      GOOGLE_CLOUD_PROJECT: '${GOOGLE_CLOUD_PROJECT}'\n"
          )
        })

        it('should let pnpm install it, without running a script it does not need', () => {
          expect(read('hotel/pnpm-workspace.yaml')).toContain(
            'allowBuilds:\n  protobufjs: false\n'
          )
        })

        it('should say that the emulator has to be provisioned again', () => {
          expect(read('hotel/README.md')).toContain(
            'The emulator forgets its topics'
          )
        })

        it('should say how to use a real project', () => {
          expect(read('hotel/README.md')).toContain(
            'gcloud auth application-default login'
          )
        })

        it('should leave no placeholders', () => {
          expectNoPlaceholders('hotel')
        })
      }
    )

    describe('with NestJS as the framework', () => {
      let result: ReturnType<typeof run>

      beforeEach(() => {
        result = run('hotel', '-f', 'nestjs', '-t', 'sqs', '-p', 'mongodb')
      })

      it('should create a Nest application, with the options written for it', () => {
        expect(result.status).toEqual(0)
        expect(existsSync(join(cwd, 'hotel/src/app.module.ts'))).toEqual(true)
        expect(existsSync(join(cwd, 'hotel/src/env.ts'))).toEqual(false)
        expect(read('hotel/src/transport.ts')).toContain(
          "config.getOrThrow('AWS_REGION')"
        )
        expect(read('hotel/src/persistence.ts')).toContain(
          "config.getOrThrow('MONGODB_URL')"
        )
      })

      it('should depend on Nest', () => {
        const { dependencies } = JSON.parse(read('hotel/package.json'))
        expect(Object.keys(dependencies)).toEqual([
          '@nestjs/common',
          '@nestjs/config',
          '@nestjs/core',
          '@nestjs/platform-express',
          '@node-ts/bus-core',
          '@node-ts/bus-messages',
          '@node-ts/bus-mongodb',
          '@node-ts/bus-nestjs',
          '@node-ts/bus-sqs',
          'reflect-metadata',
          'rxjs'
        ])
      })

      it('should run and provision it in containers', () => {
        expect(read('hotel/Dockerfile')).toContain('"dist/main.js"')
        expect(read('hotel/compose.yaml')).toContain(
          'npx bus provision dist/provision-bus.js\n'
        )
        expect(read('hotel/compose.yaml')).toContain("- '127.0.0.1:3000:3000'")
      })

      it('should leave no placeholders', () => {
        expectNoPlaceholders('hotel')
      })

      it('should end with the commands that run it', () => {
        expect(result.stdout).toContain(
          'Created hotel, on NestJS, with Amazon SQS as its transport and MongoDB as its persistence.'
        )
        expect(result.stdout).toContain(
          [
            '  npm run start:dev',
            '',
            'Then, in another terminal, send it a command:',
            '',
            '  curl -X POST http://localhost:3000/rooms/room-1/reservations'
          ].join('\n')
        )
      })
    })

    describe('with a framework that there is not', () => {
      it('should list those that there are', () => {
        const { status, stderr } = run(
          'hotel',
          '--framework=express',
          '--transport=redis',
          '--persistence=mongodb'
        )
        expect(status).toEqual(2)
        expect(stderr).toContain(
          'There\'s no framework "express". Choose one of: none, nestjs.'
        )
        expect(existsSync(join(cwd, 'hotel'))).toEqual(false)
      })
    })

    describe('with the -- that pnpm passes on', () => {
      it('should create the app', () => {
        const { status } = run('hotel', '--', '-t', 'redis', '-p', 'mongodb')
        expect(status).toEqual(0)
        expect(existsSync(join(cwd, 'hotel/package.json'))).toEqual(true)
      })
    })

    describe('with a transport and persistence on the same database', () => {
      it('should run the database once', () => {
        const { stdout } = run('hotel', '-t', 'postgres', '-p', 'postgres')
        expect(stdout).toContain('docker compose up -d --wait postgres\n')
        expect(read('hotel/compose.yaml').match(/image: postgres/g)).toEqual([
          'image: postgres'
        ])
      })
    })

    describe('with settings that do not name a host', () => {
      it('should have containers read them from where the machine does', () => {
        run('hotel', '-t', 'sqs', '-p', 'postgres')
        expect(read('hotel/compose.yaml')).toContain(
          "AWS_REGION: '${AWS_REGION}'\n"
        )
      })
    })

    describe('without a persistence', () => {
      it('should say what is missing, and create nothing', () => {
        const { status, stderr } = run('hotel', '--transport', 'sqs')
        expect(status).toEqual(2)
        expect(stderr).toContain('give --persistence too')
        expect(existsSync(join(cwd, 'hotel'))).toEqual(false)
      })
    })

    describe('with a transport that there is not', () => {
      it('should list those that there are', () => {
        const { status, stderr } = run('hotel', '-t', 'kafka', '-p', 'mongodb')
        expect(status).toEqual(2)
        expect(stderr).toContain(
          'There\'s no transport "kafka". Choose one of: postgres, rabbitmq, sqs, redis, nats, google-pubsub.'
        )
      })
    })

    describe('with the values that npm passes on when there is no --', () => {
      it('should say that npm needs it', () => {
        const { status, stderr } = run('hotel', 'rabbitmq', 'postgres')
        expect(status).toEqual(2)
        expect(stderr).toContain('With npm, options go after a `--`')
      })
    })

    describe('with a name that a queue can not have', () => {
      it('should say what it can have', () => {
        const { status, stderr } = run('My_Hotel', '-t', 'sqs', '-p', 'mongodb')
        expect(status).toEqual(1)
        expect(stderr).toContain('"My_Hotel" can\'t be the name of a service')
      })
    })

    describe('and the directory has files', () => {
      it('should leave them as they are', () => {
        mkdirSync(join(cwd, 'hotel'))
        writeFileSync(join(cwd, 'hotel/README.md'), 'mine')
        const { status, stderr } = run('hotel', '-t', 'redis', '-p', 'postgres')
        expect(status).toEqual(1)
        expect(stderr).toContain("isn't empty")
        expect(readdirSync(join(cwd, 'hotel'))).toEqual(['README.md'])
        expect(read('hotel/README.md')).toEqual('mine')
      })
    })

    describe('and the directory is a new git repository', () => {
      it('should create the app in it', () => {
        mkdirSync(join(cwd, 'hotel/.git'), { recursive: true })
        const { status } = run('hotel', '-t', 'redis', '-p', 'postgres')
        expect(status).toEqual(0)
        expect(existsSync(join(cwd, 'hotel/package.json'))).toEqual(true)
      })
    })
  })

  describe('when run in a terminal', () => {
    describe('and every question is answered', () => {
      it('should create the app, asking again after an answer it can not use', async () => {
        const terminal = terminalAnswering(
          'My Hotel',
          'hotel',
          'nestjs',
          '9',
          'rabbitmq',
          '2'
        )
        const exitCode = await runCli([], terminal, cwd)
        expect(exitCode).toEqual(0)
        expect(terminal.output).toContain('"My Hotel" can\'t be the name')
        expect(terminal.output).toContain('Type a number from 1 to 6.')
        expect(terminal.output).toContain(
          'Created hotel, on NestJS, with RabbitMQ as its transport and MySQL as its persistence.'
        )
      })
    })

    describe('and only Enter is pressed', () => {
      it('should use the defaults', async () => {
        const terminal = terminalAnswering('', '', '', '')
        await runCli([], terminal, cwd)
        expect(terminal.output).toContain(
          'Created my-service, with Postgres as its transport and Postgres as its persistence.'
        )
      })
    })

    describe('and some options are given', () => {
      it('should only ask for the rest', async () => {
        const terminal = terminalAnswering('none', 'mongodb')
        const exitCode = await runCli(['hotel', '-t', 'sqs'], terminal, cwd)
        expect(exitCode).toEqual(0)
        expect(terminal.output).not.toContain('Name of the service')
        expect(terminal.output).not.toContain('Transport:')
      })
    })

    describe('and everything but the framework is given', () => {
      it('should ask nothing, and create a plain service', async () => {
        const terminal = terminalAnswering()
        const exitCode = await runCli(
          ['hotel', '-t', 'sqs', '-p', 'postgres'],
          terminal,
          cwd
        )
        expect(exitCode).toEqual(0)
        expect(terminal.output).toContain('Created hotel, with Amazon SQS')
      })
    })

    describe('and it is interrupted', () => {
      it('should create nothing', async () => {
        const terminal = terminalAnswering('hotel', '1', '1')
        const exitCode = await runCli([], terminal, cwd)
        expect(exitCode).toEqual(130)
        expect(terminal.output).toContain('Cancelled. Nothing was created.')
        expect(readdirSync(cwd)).toEqual([])
      })
    })
  })
})
