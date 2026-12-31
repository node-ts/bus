// The application that check-bundles.mjs bundles and runs to check that every package loads, with its driver
import { AzureServiceBusTransport } from '@node-ts/bus-azure-service-bus'
import { MessageNotSendable } from '@node-ts/bus-core'
import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { MysqlPersistence } from '@node-ts/bus-mysql'
import { NatsTransport } from '@node-ts/bus-nats'
import { BusModule } from '@node-ts/bus-nestjs'
import { openTelemetry } from '@node-ts/bus-opentelemetry'
import { PostgresTransport } from '@node-ts/bus-postgres'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { RedisTransport } from '@node-ts/bus-redis'
import { SqsTransport } from '@node-ts/bus-sqs'
import { BusSqsLambdaReceiver } from '@node-ts/bus-sqs-lambda'
import { defineRepository } from '@node-ts/ddd'
import assert from 'node:assert/strict'

for (const loaded of [
  AzureServiceBusTransport,
  BusModule,
  BusSqsLambdaReceiver,
  MongodbPersistence,
  MysqlPersistence,
  NatsTransport,
  PostgresTransport,
  RedisTransport,
  SqsTransport,
  defineRepository,
  openTelemetry
]) {
  assert.equal(typeof loaded, 'function')
}

// The bus recognises an adapter's errors with `instanceof`, so both must use the same bus-core
const transport = new RabbitMqTransport({
  queueName: 'bundled-service',
  connectionString: 'amqp://127.0.0.1'
})
assert.throws(
  () =>
    transport.assertSendable({
      message: { $name: 'too-long', $version: 0 },
      attributes: { correlationId: 'x'.repeat(256) },
      headers: {}
    }),
  error => error instanceof MessageNotSendable
)
