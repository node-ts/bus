import {
  ServiceBusAdministrationClient,
  ServiceBusClient
} from '@azure/service-bus'
import { Logger } from '@node-ts/bus-core'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import { AzureServiceBusConnectionNotConfigured } from './error'
import { closeWithinLimit } from './with-time-limit'

/**
 * The transport's clients: the ones it was given, or ones created from its configuration when they're first used
 */
export class AzureServiceBusClients {
  /**
   * Whether the client for messages was created here, and so is closed here
   */
  private ownsClient = false

  constructor(
    private readonly configuration: AzureServiceBusTransportConfiguration,
    private client: ServiceBusClient | undefined,
    private administrationClient: ServiceBusAdministrationClient | undefined
  ) {}

  /**
   * The client that sends and receives messages
   * @throws AzureServiceBusConnectionNotConfigured if there's no way to create it
   */
  getClient(): ServiceBusClient {
    if (!this.client) {
      const { connectionString, fullyQualifiedNamespace, credential } =
        this.configuration
      if (connectionString) {
        this.client = new ServiceBusClient(connectionString)
      } else if (fullyQualifiedNamespace && credential) {
        this.client = new ServiceBusClient(fullyQualifiedNamespace, credential)
      } else {
        throw new AzureServiceBusConnectionNotConfigured('ServiceBusClient')
      }
      this.ownsClient = true
    }
    return this.client
  }

  /**
   * The client that creates and reads entities
   * @throws AzureServiceBusConnectionNotConfigured if there's no way to create it
   */
  getAdministrationClient(): ServiceBusAdministrationClient {
    if (!this.administrationClient) {
      const { connectionString, fullyQualifiedNamespace, credential } =
        this.configuration
      if (connectionString) {
        this.administrationClient = new ServiceBusAdministrationClient(
          connectionString
        )
      } else if (fullyQualifiedNamespace && credential) {
        this.administrationClient = new ServiceBusAdministrationClient(
          fullyQualifiedNamespace,
          credential
        )
      } else {
        throw new AzureServiceBusConnectionNotConfigured(
          'ServiceBusAdministrationClient'
        )
      }
    }
    return this.administrationClient
  }

  /**
   * Closes the client for messages, unless it was given. The next use creates another.
   */
  async close(logger: Logger): Promise<void> {
    if (this.ownsClient) {
      await closeWithinLimit('close the client', this.client, logger)
      this.client = undefined
      this.ownsClient = false
    }
  }
}
