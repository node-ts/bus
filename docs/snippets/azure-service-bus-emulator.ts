import {
  ServiceBusAdministrationClient,
  ServiceBusClient
} from '@azure/service-bus'
import { AzureServiceBusTransport } from '@node-ts/bus-azure-service-bus'
import { Bus } from '@node-ts/bus-core'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { RoomReserved } from './messages/reserve-room.js'

// The emulator's fixed development connection string. Its management API is on another port.
const emulator = (port: number) =>
  `Endpoint=sb://localhost:${port};SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`

const client = new ServiceBusClient(emulator(5672))
const transport = new AzureServiceBusTransport(
  {
    queueName: 'reservations-service',
    deadLetterQueueName: 'reservations-service-dead-letter'
  },
  client,
  new ServiceBusAdministrationClient(emulator(5300))
)

const bus = Bus.configure()
  .withTransport(transport)
  .withHandler(reserveRoomHandler)
  .withSentMessages(RoomReserved)
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()

const shutDown = () => {
  bus
    .dispose()
    // The bus doesn't close a client that it was given
    .finally(async () => client.close())
    .catch(error => {
      console.error('Failed to shut down', error)
      process.exitCode = 1
    })
}

process.once('SIGINT', shutDown)
process.once('SIGTERM', shutDown)
