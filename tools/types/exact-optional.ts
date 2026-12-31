// An application with `strict` and `exactOptionalPropertyTypes`, which tools/check-packages.mjs type checks against the
// packed packages. It's never run.
import {
  AzureServiceBusTransport,
  AzureServiceBusTransportConfiguration
} from '@node-ts/bus-azure-service-bus'
import { GenerateMessageTypesOptions } from '@node-ts/bus-cli'
import {
  Bus,
  BusMiddleware,
  ContainerContext,
  CustomResolver,
  DefaultRecoverabilityOptions,
  DelayedDeliveryOptions,
  DeliveryOptions,
  ExponentialBackoffOptions,
  handlerContext,
  InMemoryPersistence,
  InMemoryQueue,
  InMemoryQueueConfiguration,
  Persistence,
  ProvisionOptions,
  PruneOptions,
  SendOptions,
  testWorkflow,
  Transport,
  TransportPruneOptions,
  WorkflowContextOverrides,
  WorkflowScenarioOptions,
  WorkflowState
} from '@node-ts/bus-core'
import {
  GooglePubSubTransport,
  GooglePubSubTransportConfiguration
} from '@node-ts/bus-google-pubsub'
import {
  Command,
  DefineMessageOptions,
  MessageAttributes,
  messageAttributes,
  MessageAttributesInput,
  MessageTypeDefinition,
  MessageTypes
} from '@node-ts/bus-messages'
import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { MysqlPersistence } from '@node-ts/bus-mysql'
import { NatsTransport, NatsTransportConfiguration } from '@node-ts/bus-nats'
import {
  BusFeature,
  BusFeatureAsyncOptions,
  BusFeatureRegistrationOptions,
  BusHandler,
  BusModule,
  BusModuleAsyncOptions,
  BusModuleOptions,
  BusRegistrationOptions,
  BusWorkflow,
  CreateBusForProvisioningOptions
} from '@node-ts/bus-nestjs'
import { openTelemetry, OpenTelemetryOptions } from '@node-ts/bus-opentelemetry'
import {
  PostgresPersistence,
  PostgresTransport,
  PostgresTransportConfiguration
} from '@node-ts/bus-postgres'
import {
  RabbitMqTransport,
  RabbitMqTransportConfiguration
} from '@node-ts/bus-rabbitmq'
import { RedisTransport, RedisTransportConfiguration } from '@node-ts/bus-redis'
import { SqsTransport, SqsTransportConfiguration } from '@node-ts/bus-sqs'
import {
  BusSqsLambdaReceiver,
  BusSqsLambdaReceiverConfiguration
} from '@node-ts/bus-sqs-lambda'
import {
  TransportAttributeLimits,
  TransportConnectionTestOptions,
  transportConnectionTests,
  TransportTestOptions,
  transportTests
} from '@node-ts/bus-test'
import {
  Aggregate,
  AggregateChange,
  AggregateState,
  AggregateStore,
  BusContext,
  defineRepository,
  DomainEvent,
  PublishOption
} from '@node-ts/ddd'
// The application's own drivers, which it can pass to the packages
import { SNSClient } from '@aws-sdk/client-sns'
import { SQSClient } from '@aws-sdk/client-sqs'
import { ServiceBusClient } from '@azure/service-bus'
import { PubSub } from '@google-cloud/pubsub'
import { MongoClient } from 'mongodb'
import { createPool } from 'mysql2/promise'
import { Pool } from 'pg'

// The optional members of T that can be left out, but not passed as undefined
type Rejected<T> = T extends unknown
  ? {
      [K in keyof T]-?: {} extends Pick<T, K>
        ? { [P in K]: undefined } extends Pick<T, K>
          ? never
          : K
        : never
    }[keyof T]
  : never
// Fails to compile with the names of the members of T that don't take undefined
const takesUndefined = <_TRejected extends never>(): void => {}

takesUndefined<Rejected<SendOptions>>()
takesUndefined<Rejected<MessageAttributesInput>>()
takesUndefined<Rejected<DeliveryOptions>>()
takesUndefined<Rejected<DefineMessageOptions>>()
takesUndefined<
  Rejected<Pick<Transport, 'returnAddress' | 'hasMessageTopics'>>
>()
takesUndefined<Rejected<Pick<Persistence, 'durable'>>>()
takesUndefined<Rejected<TransportPruneOptions>>()
takesUndefined<Rejected<MessageTypes>>()
takesUndefined<Rejected<MessageTypeDefinition>>()
takesUndefined<
  Rejected<Pick<WorkflowContextOverrides<WorkflowState>, 'replyTo'>>
>()
takesUndefined<Rejected<BusMiddleware>>()
takesUndefined<Rejected<Pick<ContainerContext, 'transportMessage'>>>()
takesUndefined<Rejected<CustomResolver<Command>>>()
takesUndefined<Rejected<InMemoryQueueConfiguration>>()
takesUndefined<Rejected<DelayedDeliveryOptions>>()
takesUndefined<Rejected<ProvisionOptions>>()
takesUndefined<Rejected<PruneOptions>>()
takesUndefined<Rejected<DefaultRecoverabilityOptions>>()
takesUndefined<Rejected<ExponentialBackoffOptions>>()
takesUndefined<Rejected<WorkflowScenarioOptions<WorkflowState>>>()
takesUndefined<Rejected<AzureServiceBusTransportConfiguration>>()
takesUndefined<Rejected<GooglePubSubTransportConfiguration>>()
takesUndefined<Rejected<NatsTransportConfiguration>>()
takesUndefined<Rejected<PostgresTransportConfiguration>>()
takesUndefined<Rejected<RabbitMqTransportConfiguration>>()
takesUndefined<Rejected<RedisTransportConfiguration>>()
takesUndefined<Rejected<SqsTransportConfiguration>>()
takesUndefined<Rejected<BusSqsLambdaReceiverConfiguration>>()
takesUndefined<Rejected<BusModuleOptions>>()
// imports is NestJS' own
takesUndefined<Exclude<Rejected<BusModuleAsyncOptions>, 'imports'>>()
takesUndefined<Rejected<BusFeature>>()
takesUndefined<Rejected<Pick<BusFeatureAsyncOptions<[]>, 'inject'>>>()
takesUndefined<Rejected<BusFeatureRegistrationOptions>>()
takesUndefined<Rejected<BusRegistrationOptions>>()
takesUndefined<Rejected<CreateBusForProvisioningOptions>>()
takesUndefined<Rejected<OpenTelemetryOptions>>()
takesUndefined<Rejected<GenerateMessageTypesOptions>>()
takesUndefined<Rejected<TransportTestOptions>>()
takesUndefined<Rejected<TransportAttributeLimits>>()
takesUndefined<Rejected<TransportConnectionTestOptions>>()
takesUndefined<Rejected<Pick<BusContext, 'transaction'>>>()
takesUndefined<Rejected<PublishOption<AggregateState, DomainEvent, unknown>>>()

const postgresConnection = { connection: {}, schemaName: 'bus' }
const mysqlConnection = { connection: {}, databaseName: 'bus' }
const mongodbConnection = { connection: '', databaseName: 'bus' }

// Every transport and persistence is one
export const transports: Transport[] = [
  new InMemoryQueue(),
  new AzureServiceBusTransport({ queueName: 'app' }),
  new GooglePubSubTransport({ queueName: 'app' }),
  new NatsTransport({ queueName: 'app' }),
  new PostgresTransport({ queueName: 'app', ...postgresConnection }),
  new RabbitMqTransport({ queueName: 'app', connectionString: '' }),
  new RedisTransport({ queueName: 'app' }),
  new SqsTransport({ queueName: 'app' })
]
export const persistences: Persistence[] = [
  new InMemoryPersistence(),
  new PostgresPersistence(postgresConnection),
  new MysqlPersistence(mysqlConnection),
  new MongodbPersistence(mongodbConnection)
]

export const bus = Bus.configure()
  .withTransport(new SqsTransport({ queueName: 'app' }))
  .withPersistence(new PostgresPersistence(postgresConnection))
  .withMiddleware(openTelemetry())
  .withReceiver(new BusSqsLambdaReceiver())

export const nestModule = BusModule.forRoot({
  configure: configuration => configuration
})

export const fakeContext = handlerContext({
  replyTo: undefined,
  correlationId: undefined
})
export const attributes = messageAttributes({ correlationId: undefined })

export const nestRegistrations = [
  BusHandler({ generatedTypes: undefined }),
  BusWorkflow({ generatedTypes: undefined }),
  BusModule.forFeature({ handlers: [], generatedTypes: undefined }),
  BusModule.forFeatureAsync({
    useFactory: () => ({}),
    generatedTypes: undefined
  })
]

// MessageAttributes, which handlers and middleware read, can still be copied into a type with exact optional members
export const copied = (
  received: MessageAttributes
): { correlationId?: string; replyTo?: string } => received

export const withOwnDrivers = [
  new SqsTransport({ queueName: 'app' }, new SQSClient({}), new SNSClient({})),
  new PostgresTransport(
    { queueName: 'app', ...postgresConnection },
    new Pool()
  ),
  new PostgresPersistence(postgresConnection, new Pool()),
  new MysqlPersistence(mysqlConnection, createPool({})),
  new MongodbPersistence(mongodbConnection, new MongoClient(''))
]
export const azureWithOwnClient = (
  client: ServiceBusClient
): AzureServiceBusTransport =>
  new AzureServiceBusTransport({ queueName: 'app' }, client)

export const googleWithOwnClient = (client: PubSub): GooglePubSubTransport =>
  new GooglePubSubTransport({ queueName: 'app' }, client)

interface OrderState {
  readonly id: string
  readonly note?: string
}
interface NoteChanged {
  readonly type: 'note-changed'
}
export class Order extends Aggregate<OrderState, NoteChanged> {
  removeNote(): void {
    this.record({ type: 'note-changed' }, { note: undefined })
  }
}
export const changeNote = async (
  store: AggregateStore<OrderState, BusContext>
): Promise<AggregateChange<OrderState, NoteChanged>> =>
  bus.build().transaction(async ctx =>
    defineRepository<OrderState, NoteChanged, BusContext>({
      name: 'Order',
      store,
      publish: { 'note-changed': 'private' }
    }).change(ctx, 'order-1', state => ({
      state: { ...state, note: 'Ring twice' },
      events: [{ type: 'note-changed' }]
    }))
  )

// A transport of the application's own
export class OwnTransport extends InMemoryQueue implements Transport {
  readonly returnAddress: string | undefined
}

export const testHelpers = (
  workflow: Parameters<typeof testWorkflow>[0],
  transport: Transport
): void => {
  testWorkflow(workflow, { now: undefined, context: undefined })
  transportTests(
    transport,
    async () => {},
    undefined,
    async () => []
  )
  transportConnectionTests(
    { host: 'localhost', port: 1 },
    () => new InMemoryQueue()
  )
}
