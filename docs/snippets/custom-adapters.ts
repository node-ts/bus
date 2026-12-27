import { Bus } from '@node-ts/bus-core'
import { messageTypes } from './message-types.generated.js'
import { documentStore } from './persistence/document-store.js'
import { MyPersistence } from './persistence/my-persistence.js'
import { brokerClient } from './transports/broker-client.js'
import { MyTransport } from './transports/my-transport.js'

// #region transport
const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withTransport(
    new MyTransport(
      {
        queueName: 'reservations-service',
        connectionString: 'broker://localhost'
      },
      brokerClient
    )
  )
  .build()
// #endregion transport

// #region persistence
Bus.configure()
  .withMessageTypes(messageTypes)
  .withPersistence(new MyPersistence(documentStore))
// #endregion persistence

await bus.initialize()
