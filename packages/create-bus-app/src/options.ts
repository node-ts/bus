/**
 * What a person can choose
 */
export interface Choice {
  /**
   * The name shown to people, such as `RabbitMQ`
   */
  label: string
  /**
   * A few words on what it is
   */
  description: string
}

/**
 * What an app can be written with. Its code is in the template's `frameworks` folder, with a `transport.ts` and
 * `persistence.ts` for each of those.
 */
export interface Framework extends Choice {
  /**
   * The packages that the app depends on for it
   */
  dependencies: string[]
  /**
   * The packages that the app is developed with for it
   */
  devDependencies: string[]
  /**
   * The app's own settings, on the developer's machine. Containers don't get them.
   */
  env: Record<string, string>
  /**
   * What it replaces in the template's `shared` files, by the name between `{{` and `}}`
   */
  shared: {
    /**
     * The files that configure the build
     */
    buildConfig: string
    /**
     * The file that configures the bus
     */
    busFile: string
    /**
     * The file that runs the app
     */
    main: string
    /**
     * The arguments of `bus provision`
     */
    provision: string
    /**
     * The tests, which the image leaves out
     */
    tests: string
  }
  /**
   * The npm script that runs the app while it's developed
   */
  run: string
  /**
   * The command that asks the running app for something
   */
  send: string
}

/**
 * A transport or persistence that an app can be created with. Its code is in the `transports` or `persistences` folder
 * of each framework.
 */
export interface Option extends Choice {
  /**
   * The package that the app depends on for it
   */
  package: string
  /**
   * The peer dependencies of that package, which the app depends on too, since yarn doesn't install them by itself
   */
  peerDependencies?: string[]
  /**
   * The Docker Compose service that it runs on, which is a file in the template's `services` folder
   */
  service: string
  /**
   * The app's settings for it, on the developer's machine. In a container, `localhost` becomes the service.
   */
  env: Record<string, string>
  /**
   * The dependencies of the package whose install script the app doesn't need. pnpm fails the install until the app
   * says whether each may run, in a `pnpm-workspace.yaml`, which npm and yarn don't read.
   */
  ignoredBuilds?: string[]
  /**
   * What the README adds to what it says about provisioning while developing
   */
  develop?: string
  /**
   * What the README says about deploying with it, if setting other values for `env` isn't enough
   */
  deploy?: string
}

/**
 * What can be chosen, by the name given to an option such as `--transport`. The first is the default in a terminal.
 */
export type Choices<T extends Choice = Choice> = Record<string, T>

/**
 * What an app is written with when `--framework` isn't given
 */
export const DEFAULT_FRAMEWORK = 'none'

export const FRAMEWORKS: Choices<Framework> = {
  none: {
    label: 'None',
    description: 'plain TypeScript',
    dependencies: [],
    devDependencies: [],
    env: {},
    shared: {
      buildConfig: 'tsconfig.json',
      busFile: 'src/bus.ts',
      main: 'dist/index.js',
      provision: 'dist/bus.js --export busConfiguration',
      tests: '**/*.test.ts'
    },
    run: 'dev',
    send: 'npm run send'
  },
  nestjs: {
    label: 'NestJS',
    description: 'a Nest application, with the bus in its modules',
    dependencies: [
      '@nestjs/common',
      '@nestjs/config',
      '@nestjs/core',
      '@nestjs/platform-express',
      '@node-ts/bus-nestjs',
      'reflect-metadata',
      'rxjs'
    ],
    devDependencies: [
      '@nestjs/cli',
      '@nestjs/testing',
      '@types/supertest',
      'supertest',
      // Vitest needs it, and yarn doesn't install what it only asks for
      'vite',
      'vitest'
    ],
    env: { PORT: '3000' },
    shared: {
      buildConfig: 'nest-cli.json tsconfig*.json',
      busFile: 'src/app.module.ts',
      main: 'dist/main.js',
      provision: 'dist/provision-bus.js',
      tests: '**/*.spec.ts'
    },
    run: 'start:dev',
    send: 'curl -X POST http://localhost:3000/rooms/room-1/reservations'
  }
}

const POSTGRES_ENV = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/postgres'
}

export const TRANSPORTS: Choices<Option> = {
  postgres: {
    label: 'Postgres',
    description: 'queues in Postgres tables, with no broker to run',
    package: '@node-ts/bus-postgres',
    service: 'postgres',
    env: POSTGRES_ENV
  },
  rabbitmq: {
    label: 'RabbitMQ',
    description: 'exchanges and queues on a RabbitMQ broker',
    package: '@node-ts/bus-rabbitmq',
    service: 'rabbitmq',
    env: { RABBITMQ_URL: 'amqp://guest:guest@localhost:5672' }
  },
  sqs: {
    label: 'Amazon SQS',
    description: 'SQS queues and SNS topics, on LocalStack in development',
    package: '@node-ts/bus-sqs',
    service: 'localstack',
    env: {
      AWS_ENDPOINT_URL: 'http://localhost:4566',
      AWS_REGION: 'us-east-1',
      AWS_ACCOUNT_ID: '000000000000',
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test'
    }
  },
  redis: {
    label: 'Redis',
    description: 'a stream per queue, on Redis or Valkey',
    package: '@node-ts/bus-redis',
    peerDependencies: ['redis'],
    service: 'redis',
    env: { REDIS_URL: 'redis://localhost:6379' }
  },
  nats: {
    label: 'NATS',
    description: 'JetStream streams on a NATS server',
    package: '@node-ts/bus-nats',
    service: 'nats',
    env: { NATS_URL: 'nats://localhost:4222' }
  },
  'google-pubsub': {
    label: 'Google Cloud Pub/Sub',
    description: 'a topic per message, on the emulator in development',
    package: '@node-ts/bus-google-pubsub',
    service: 'pubsub',
    env: {
      PUBSUB_EMULATOR_HOST: 'localhost:8085',
      GOOGLE_CLOUD_PROJECT: 'local-project'
    },
    // Its script only warns about how a dependent has declared it
    ignoredBuilds: ['protobufjs'],
    develop:
      'The emulator forgets its topics when it stops, so run it again after you start the emulator again.',
    deploy:
      "On Google Cloud, set `GOOGLE_CLOUD_PROJECT` to your project, and leave out `PUBSUB_EMULATOR_HOST`, which is for the emulator. Google's client finds the credentials of the service account that the service runs as. To use a real project from your machine, run `gcloud auth application-default login`, then put your `GOOGLE_CLOUD_PROJECT` and an empty `PUBSUB_EMULATOR_HOST=` in `.env.local`. The docs have [other credentials](https://node-ts.github.io/bus/transports/google-pubsub#credentials), and the roles that [provisioning](https://node-ts.github.io/bus/transports/google-pubsub#provisioning) and [the service](https://node-ts.github.io/bus/transports/google-pubsub#runtime-permissions) need. If the `Dockerfile` installs with pnpm, copy `pnpm-workspace.yaml` in with the lockfile."
  }
}

export const PERSISTENCES: Choices<Option> = {
  postgres: {
    label: 'Postgres',
    description: 'a table per workflow',
    package: '@node-ts/bus-postgres',
    service: 'postgres',
    env: POSTGRES_ENV
  },
  mysql: {
    label: 'MySQL',
    description: 'a table per workflow, on MySQL or MariaDB',
    package: '@node-ts/bus-mysql',
    service: 'mysql',
    env: {
      MYSQL_URL:
        'mysql://root:mysql@localhost:3306?allowPublicKeyRetrieval=true'
    }
  },
  mongodb: {
    label: 'MongoDB',
    description: 'a collection per workflow',
    package: '@node-ts/bus-mongodb',
    service: 'mongodb',
    env: {
      MONGODB_URL: 'mongodb://localhost:27017/?directConnection=true'
    }
  }
}
