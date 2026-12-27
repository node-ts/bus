/// <reference types="jest" />
// #region suite
import { transportConnectionTests } from '@node-ts/bus-test'
import { createBrokerClient } from './broker-client'
import { MyTransport } from './my-transport'

describe('MyTransport', () => {
  transportConnectionTests({ host: 'localhost', port: 4000 }, proxy => {
    const connectionString = `broker://${proxy.host}:${proxy.port}`
    return new MyTransport(
      { queueName: 'bus-connection-test', connectionString },
      createBrokerClient(connectionString)
    )
  })
})
// #endregion suite
