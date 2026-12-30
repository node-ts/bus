import { sleep } from '@node-ts/bus-core'

const MANAGEMENT_URL =
  process.env.RABBITMQ_MANAGEMENT_URL || 'http://127.0.0.1:15672'
const AUTHORIZATION = `Basic ${Buffer.from('guest:guest').toString('base64')}`

interface ManagementConnection {
  name: string
  client_properties?: { connection_name?: string }
}

const request = async <T>(
  path: string,
  method = 'GET',
  body?: object
): Promise<T> => {
  const response = await fetch(`${MANAGEMENT_URL}/api${path}`, {
    method,
    headers: {
      authorization: AUTHORIZATION,
      'content-type': 'application/json'
    },
    body: body && JSON.stringify(body)
  })
  if (!response.ok) {
    throw new Error(
      `RabbitMQ management ${method} ${path} failed with ${response.status}`
    )
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : undefined) as T
}

/**
 * Force-closes every broker connection opened with the given connection name, as a network drop or
 * broker-side close would. Waits for the connection to show up first, since the management API
 * lists new connections with a short delay.
 */
export const closeConnections = async (connectionName: string) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const connections = await request<ManagementConnection[]>('/connections')
    const matching = connections.filter(
      c => c.client_properties?.connection_name === connectionName
    )
    if (matching.length) {
      await Promise.all(
        matching.map(c =>
          request(`/connections/${encodeURIComponent(c.name)}`, 'DELETE')
        )
      )
      return
    }
    await sleep(100)
  }
  throw new Error(`No RabbitMQ connection named ${connectionName} was found`)
}

/**
 * A queue as listed by the management API
 */
export interface ManagementQueue {
  name: string
  type: string
  durable: boolean
  arguments: Record<string, unknown>
  /**
   * Undefined until the management API has counted, which it does every few seconds
   */
  messages_unacknowledged?: number
}

/**
 * Lists the queues whose names start with the given prefix
 * @param virtualHost the virtual host they're on, URL encoded
 */
export const getQueues = async (
  namePrefix: string,
  virtualHost = '%2F'
): Promise<ManagementQueue[]> => {
  const queues = await request<ManagementQueue[]>(`/queues/${virtualHost}`)
  return queues.filter(q => q.name.startsWith(namePrefix))
}

/**
 * Creates a virtual host that the guest user has every permission on
 * @param defaultQueueType the type of the queues that are declared without one
 */
export const createVirtualHost = async (
  name: string,
  defaultQueueType: 'classic' | 'quorum'
): Promise<void> => {
  await request(`/vhosts/${name}`, 'PUT', {
    default_queue_type: defaultQueueType
  })
  await request(`/permissions/${name}/guest`, 'PUT', {
    configure: '.*',
    write: '.*',
    read: '.*'
  })
}

/**
 * Deletes a virtual host with everything on it
 */
export const deleteVirtualHost = async (name: string): Promise<void> =>
  request(`/vhosts/${name}`, 'DELETE')

/**
 * Has a virtual host's quorum queues drop or dead-letter a message after fewer deliveries than their arguments say
 * @param pattern matches the names of the queues
 */
export const setDeliveryLimit = async (
  virtualHost: string,
  limit: number,
  pattern = '.*'
): Promise<void> =>
  request(`/policies/${virtualHost}/delivery-limit`, 'PUT', {
    pattern,
    'apply-to': 'quorum_queues',
    definition: { 'delivery-limit': limit }
  })

/**
 * Waits until the management API knows the delivery limit of a queue, which takes it seconds after the queue is declared
 */
export const untilDeliveryLimitIsKnown = async (
  virtualHost: string,
  queueName: string
): Promise<void> => {
  while (
    !(
      await request<{ effective_policy_definition?: object }>(
        `/queues/${virtualHost}/${queueName}`
      )
    ).effective_policy_definition
  ) {
    await sleep(100)
  }
}

/**
 * Creates a user with every permission on the default vhost, and its name as its password
 */
export const createUser = async (username: string): Promise<void> => {
  await request(`/users/${username}`, 'PUT', { password: username, tags: '' })
  await setPermissions(username)
}

/**
 * Gives a user every permission on the default vhost, other than those given
 */
export const setPermissions = async (
  username: string,
  permissions: { configure?: string; write?: string; read?: string } = {}
): Promise<void> =>
  request(`/permissions/%2F/${username}`, 'PUT', {
    configure: '.*',
    write: '.*',
    read: '.*',
    ...permissions
  })

export const deleteUser = async (username: string): Promise<void> =>
  request(`/users/${username}`, 'DELETE')

/**
 * A binding as listed by the management API
 */
export interface ManagementBinding {
  source: string
  routing_key: string
  arguments: Record<string, unknown>
}

/**
 * Lists the bindings of a queue on the default vhost
 */
export const getQueueBindings = async (
  queueName: string
): Promise<ManagementBinding[]> =>
  request<ManagementBinding[]>(
    `/queues/%2F/${encodeURIComponent(queueName)}/bindings`
  )
