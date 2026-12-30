// Stands in for the client library of the broker a transport adapts. It isn't
// shown on the site.

/**
 * A message as the broker delivers it
 */
export interface BrokerMessage {
  id: string
  body: string
  headers: Record<string, string>
  /**
   * How many times the broker has delivered the message
   */
  deliveryCount: number
}

export interface BrokerClient {
  /**
   * When it lost its connection, until it's connected again
   */
  readonly lostAt: Date | undefined
  connect(): Promise<void>
  close(): Promise<void>
  destroy(): void
  createQueue(queue: string): Promise<void>
  createTopic(topic: string): Promise<void>
  queueExists(queue: string): Promise<boolean>
  subscribe(queue: string, topic: string): Promise<void>
  isSubscribed(queue: string, topic: string): Promise<boolean>
  publish(
    topic: string,
    body: string,
    headers: Record<string, string>
  ): Promise<void>
  sendToQueue(
    queue: string,
    body: string,
    headers: Record<string, string>
  ): Promise<void>
  receive(queue: string): Promise<BrokerMessage | undefined>
  ack(queue: string, messageId: string): Promise<void>
  retry(queue: string, messageId: string, delayMs: number): Promise<void>
  moveTo(queue: string, message: BrokerMessage): Promise<void>
  readAll(queue: string): Promise<BrokerMessage[]>
}

/**
 * What the client throws for a queue that doesn't exist
 */
export declare class QueueNotFoundError extends Error {}

export declare const brokerClient: BrokerClient

export declare const createBrokerClient: (
  connectionString: string
) => BrokerClient
