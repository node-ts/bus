/**
 * A transport or persistence that an app can be created with. Its code is in the template's `transports` or
 * `persistences` folder.
 */
export interface Option {
  /**
   * The name shown to people, such as `RabbitMQ`
   */
  label: string
  /**
   * A few words on what it is
   */
  description: string
  /**
   * The package that the app depends on for it
   */
  package: string
  /**
   * The Docker Compose service that it runs on, which is a file in the template's `services` folder
   */
  service: string
  /**
   * The app's settings for it, on the developer's machine. In a container, `localhost` becomes the service.
   */
  env: Record<string, string>
}

/**
 * What can be chosen, by the name given to `--transport` or `--persistence`. The first is the default in a terminal.
 */
export type Options = Record<string, Option>

const POSTGRES_ENV = {
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/postgres'
}

export const TRANSPORTS: Options = {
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
    service: 'redis',
    env: { REDIS_URL: 'redis://localhost:6379' }
  }
}

export const PERSISTENCES: Options = {
  postgres: {
    label: 'Postgres',
    description: 'a table per workflow',
    package: '@node-ts/bus-postgres',
    service: 'postgres',
    env: POSTGRES_ENV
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
