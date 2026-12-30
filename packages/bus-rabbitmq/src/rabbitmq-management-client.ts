import { RabbitMqManagementRequestFailed } from './error'
import { removeInvalidUrl } from './explain-error'

/**
 * How long a request to the management API may take, including reading its response
 */
const REQUEST_TIMEOUT_MS = 30_000

/**
 * A binding as the management API lists it
 */
export interface RabbitMqManagementBinding {
  /**
   * The exchange, which is `''` for the default exchange
   */
  source: string
  destination: string
  destination_type: 'queue' | 'exchange'
  routing_key: string
  arguments?: { [argument: string]: unknown }
}

/**
 * An exchange as the management API describes it
 */
export interface RabbitMqManagementExchange {
  name: string
  type: string
}

/**
 * What the management API says about a queue's delivery limit. A few seconds after the queue is declared, or a policy changes,
 * it says nothing yet, or what was there before.
 */
export interface RabbitMqManagementQueue {
  type: string
  arguments?: { [argument: string]: unknown }
  /**
   * The limit that applies, from RabbitMQ 4.0
   */
  delivery_limit?: number | 'unlimited'
  /**
   * What the policy and the operator policy set together
   */
  effective_policy_definition?: { [setting: string]: unknown }
}

/**
 * Where the management API is, how to authenticate with it, and the vhost of the transport's connection
 */
export interface RabbitMqManagementSettings {
  /**
   * The management API's URL, without credentials or a trailing slash
   */
  baseUrl: string
  /**
   * The value of the `authorization` header
   */
  authorization: string
  vhost: string
}

/**
 * Parses a URL that can have a password in it
 * @throws the error of Node.js if it's invalid, without the URL
 */
const parseUrl = (url: string): URL => {
  try {
    return new URL(url)
  } catch (error) {
    removeInvalidUrl(error)
    throw error
  }
}

/**
 * Works out how to reach the management API. The user and password come from `managementUrl` when it has a user,
 * otherwise from the AMQP `connectionString`, and default to `guest` as amqplib's do. The vhost is the path of the
 * connection string, as amqplib reads it, which is `/` when there's none.
 * @param managementUrl the URL of the management API, such as `http://rabbitmq:15672`
 * @param connectionString the AMQP URL the transport connects with
 */
export const resolveManagementSettings = (
  managementUrl: string,
  connectionString: string
): RabbitMqManagementSettings => {
  const management = parseUrl(managementUrl)
  const connection = parseUrl(connectionString)
  const credentialsFrom = management.username ? management : connection
  const hasCredentials =
    credentialsFrom.username !== '' || credentialsFrom.password !== ''
  const user = hasCredentials
    ? decodeURIComponent(credentialsFrom.username)
    : 'guest'
  const password = hasCredentials
    ? decodeURIComponent(credentialsFrom.password)
    : 'guest'
  management.username = ''
  management.password = ''
  management.search = ''
  management.hash = ''
  const vhostPath = connection.pathname.slice(1)
  return {
    baseUrl: management.href.replace(/\/+$/, ''),
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
    vhost: vhostPath ? decodeURIComponent(vhostPath) : '/'
  }
}

/**
 * Reads what AMQP can't from RabbitMQ's management API, such as the bindings of a queue or its delivery limit. It only reads.
 */
export class RabbitMqManagementClient {
  private readonly settings: RabbitMqManagementSettings

  /**
   * @param managementUrl the URL of the management API, such as `http://rabbitmq:15672`
   * @param connectionString the AMQP URL the transport connects with, for its vhost and, unless `managementUrl` has
   * them, its credentials
   * @param requestTimeoutMs how long each request may take before it fails
   */
  constructor(
    managementUrl: string,
    connectionString: string,
    private readonly requestTimeoutMs: number = REQUEST_TIMEOUT_MS
  ) {
    this.settings = resolveManagementSettings(managementUrl, connectionString)
  }

  /**
   * Lists the bindings whose destination is a queue, from `GET /api/queues/{vhost}/{queue}/bindings`
   * @returns the bindings, or `undefined` if the queue doesn't exist
   * @throws RabbitMqManagementRequestFailed if the API can't be reached or refuses the request
   */
  async getQueueBindings(
    queueName: string
  ): Promise<RabbitMqManagementBinding[] | undefined> {
    return this.get<RabbitMqManagementBinding[]>(
      `/queues/${encodeURIComponent(this.settings.vhost)}/${encodeURIComponent(queueName)}/bindings`
    )
  }

  /**
   * Finds out after how many deliveries a queue deletes or dead-letters a message, from `GET /api/queues/{vhost}/{queue}`
   * @param version the broker's version, such as `4.1.8`
   * @returns the limit, which is infinite for a queue without one, or `undefined` if the API doesn't say (yet)
   * @throws RabbitMqManagementRequestFailed if the API can't be reached or refuses the request
   */
  async getDeliveryLimit(
    queueName: string,
    version: string
  ): Promise<number | undefined> {
    const queue = await this.get<RabbitMqManagementQueue>(
      `/queues/${encodeURIComponent(this.settings.vhost)}/${encodeURIComponent(queueName)}`
    )
    if (queue?.type === 'classic') {
      return Infinity
    }
    // Without the policy, the answer is from before it knew the queue
    if (!queue?.effective_policy_definition) {
      return undefined
    }
    if (version.startsWith('3.')) {
      const limits = [
        queue.arguments?.['x-delivery-limit'],
        queue.effective_policy_definition['delivery-limit']
      ].filter(limit => typeof limit === 'number')
      return Math.min(...limits)
    }
    return queue.delivery_limit === 'unlimited'
      ? Infinity
      : queue.delivery_limit
  }

  /**
   * Describes an exchange, from `GET /api/exchanges/{vhost}/{exchange}`
   * @returns the exchange, or `undefined` if it doesn't exist
   * @throws RabbitMqManagementRequestFailed if the API can't be reached or refuses the request
   */
  async getExchange(
    exchangeName: string
  ): Promise<RabbitMqManagementExchange | undefined> {
    return this.get<RabbitMqManagementExchange>(
      `/exchanges/${encodeURIComponent(this.settings.vhost)}/${encodeURIComponent(exchangeName)}`
    )
  }

  /**
   * Makes a GET request to the management API
   * @returns the JSON response, or `undefined` for a 404
   */
  private async get<T>(path: string): Promise<T | undefined> {
    let response: Response
    let body: string
    try {
      response = await fetch(`${this.settings.baseUrl}/api${path}`, {
        headers: { authorization: this.settings.authorization },
        signal: AbortSignal.timeout(this.requestTimeoutMs)
      })
      body = await response.text()
    } catch (error) {
      throw new RabbitMqManagementRequestFailed(path, undefined, error)
    }
    if (response.status === 404) {
      return undefined
    }
    if (!response.ok) {
      throw new RabbitMqManagementRequestFailed(path, response.status)
    }
    return JSON.parse(body) as T
  }
}
