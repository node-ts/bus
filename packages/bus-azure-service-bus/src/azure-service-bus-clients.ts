import {
  ServiceBusAdministrationClient,
  ServiceBusClient
} from '@azure/service-bus'
import { Logger } from '@node-ts/bus-core'
import { setMaxListeners } from 'node:events'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import {
  AzureServiceBusConnectionNotConfigured,
  AzureServiceBusTransportDisposed
} from './error'
import { closeWithinLimit } from './with-time-limit'

/**
 * What the client keeps to itself. It has no way to close a connection without waiting for Service Bus to agree, which
 * it does for minutes, or to tell whether it's connected. Another version may not have any of it.
 */
interface ClientInternals {
  _connectionContext?: {
    /**
     * Whether the client was closed. If it wasn't, it connects again once the connection is lost.
     */
    wasConnectionCloseCalled?: boolean
    connection?: {
      isOpen?(): unknown
      _connection?: { socket?: { destroy?(error: Error): void } }
    }
  }
}

/**
 * The part of the administration client that sends every request
 */
type RequestSender = Pick<ServiceBusAdministrationClient, 'sendRequest'>

/**
 * The transport's clients: the ones it was given, or ones created from its configuration when they're first used
 */
export class AzureServiceBusClients {
  /**
   * Whether the client for messages was created here, and so is closed here
   */
  private ownsClient = false
  private readonly closing = new AbortController()

  constructor(
    private readonly configuration: AzureServiceBusTransportConfiguration,
    private client: ServiceBusClient | undefined,
    private administrationClient: ServiceBusAdministrationClient | undefined
  ) {
    // Everything that waits for Service Bus listens to it
    setMaxListeners(0, this.closed)
  }

  /**
   * Aborted once the clients are closed, with an `AzureServiceBusTransportDisposed`, which ends whatever still waits for
   * Service Bus
   */
  get closed(): AbortSignal {
    return this.closing.signal
  }

  /**
   * The client that sends and receives messages
   * @throws AzureServiceBusConnectionNotConfigured if there's no way to create it
   * @throws AzureServiceBusTransportDisposed if it's closed
   */
  getClient(): ServiceBusClient {
    this.closed.throwIfAborted()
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
   * Whether the client's connection is open, or `undefined` if the client doesn't say
   */
  get isConnectionOpen(): boolean | undefined {
    try {
      const isOpen = (
        this.client as object as ClientInternals | undefined
      )?._connectionContext?.connection?.isOpen?.()
      return typeof isOpen === 'boolean' ? isOpen : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The client that creates and reads entities. Its requests are aborted when the clients are closed.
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
    const client: RequestSender = this.administrationClient
    const sendRequest: RequestSender['sendRequest'] = async request => {
      request.abortSignal ??= this.closed
      return client.sendRequest(request)
    }
    // The client given may be used elsewhere too, so it isn't changed
    return Object.create(client, {
      sendRequest: { value: sendRequest }
    }) as ServiceBusAdministrationClient
  }

  /**
   * Closes the client for messages, unless it was given. If Service Bus doesn't answer within the time limit, its
   * connection is closed anyway.
   */
  async close(logger: Logger): Promise<void> {
    if (this.ownsClient && !this.closed.aborted) {
      await closeWithinLimit(
        'close the client',
        this.client,
        logger,
        this.closed
      )
    }
    this.destroy()
  }

  /**
   * Ends everything that's waiting for Service Bus, and closes the connection at once, unless the client was given
   */
  destroy(): void {
    if (this.closed.aborted) {
      return
    }
    this.closing.abort(new AzureServiceBusTransportDisposed())
    if (!this.client || !this.ownsClient) {
      return
    }
    // Stops its links from being opened again. It then waits for an answer that can't come.
    this.client.close().catch(() => undefined)
    const context = (this.client as object as ClientInternals)
      ._connectionContext
    if (context) {
      context.wasConnectionCloseCalled = true
      context.connection?._connection?.socket?.destroy?.(
        this.closed.reason as Error
      )
    }
  }
}
