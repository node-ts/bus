import { MessageSerializer } from '../serialization'
import { TransportMessage } from '../transport'
import { ReceivedBatch } from './received-batch'
import { ReceivedMessageFailure } from './received-message-failure'

/**
 * When used, the app will be responsible for receiving its own messages rather than subscribing directly
 * to the transport. This can be useful for local testing or in serverless environments, where the cloud
 * will manage receiving a message from the transport and passing it directly to the serverless container.
 */
export interface Receiver<
  TReceivedMessage = unknown,
  TTransportMessage extends TransportMessage<unknown> =
    TransportMessage<unknown>,
  TReceiveResult = unknown
> {
  /**
   * Invoked when a message is received by the application and needs to be converted into a transport message
   * so that it can be passed to the dispatcher and send to handlers. Return new transport messages each time, as
   * `Transport.readNextMessage()` does.
   *
   * Throwing fails everything that was received. To fail only a message that can't be read, return it with a
   * `readError` and a placeholder `domainMessage`, as the example of `toReceiveResult` does.
   *
   * @param receivedMessage The message received by the app
   * @param messageSerializer The configured serializer, which can be used to deserialize the incoming message
   */
  receive(
    receivedMessage: TReceivedMessage,
    messageSerializer: MessageSerializer
  ): Promise<TTransportMessage | TTransportMessage[]>

  /**
   * Optional. When implemented, each received message is handled independently: a failing message no longer
   * makes `bus.receive()` reject straight away. Instead, once every message has been handled, this is called with
   * the ones that failed and its return value is returned by `bus.receive()`. Throw from it to fail the whole
   * batch. Messages without a handler are reported as failures with a `HandlerNotRegistered` error while they're being
   * retried, and messages that a handler returned with `bus.returnMessage()` with a `ReceivedMessageReturnedToQueue`
   * error. Messages the recoverability policy or `failMessage()` moved to the dead letter queue aren't reported, and
   * nor are those `withUnhandledMessages()` discards, which count as handled.
   *
   * When not implemented, `bus.receive()` rejects as soon as any message fails.
   *
   * If the host then retries the whole batch, first delete the messages that were handled with
   * `batch.deleteMessages(batch.handled)`, so they aren't handled again.
   *
   * @param failures The messages that failed to be handled, and why. Empty when all succeeded.
   * @param batch The messages that were handled, and a way to delete them
   * @returns The value that `bus.receive()` resolves with, e.g. a partial batch response for the host.
   * @example
   * // Without this hook, one bad message in a batch of 10 makes bus.receive() reject, and the host retries all 10,
   * // re-running the 9 handlers that already succeeded. With it, the receiver tells the host which ones to retry.
   * // Here, a Lambda with `ReportBatchItemFailures` enabled retries only the listed SQS records and deletes the rest.
   * class SqsBatchReceiver implements Receiver<SQSEvent, TransportMessage<SQSRecord>, SQSBatchResponse> {
   *   async receive(event: SQSEvent, serializer: MessageSerializer) {
   *     return event.Records.map(record => {
   *       const message = {
   *         id: record.messageId,
   *         attributes: { attributes: {}, stickyAttributes: {} },
   *         raw: record,
   *         failedAttempts: Number(record.attributes.ApproximateReceiveCount) - 1
   *       }
   *       try {
   *         return { ...message, domainMessage: serializer.deserialize(record.body) }
   *       } catch (error) {
   *         // Fails only this record, where throwing would fail the whole batch
   *         return {
   *           ...message,
   *           domainMessage: { $name: 'unreadable', $version: 0 },
   *           readError: error as Error
   *         }
   *       }
   *     })
   *   }
   *
   *   toReceiveResult(failures: ReceivedMessageFailure<TransportMessage<SQSRecord>>[]): SQSBatchResponse {
   *     // Every failure is visible in one place, e.g. to count retries separately from real errors
   *     failures.forEach(({ message, error }) =>
   *       metrics.increment(error instanceof ReceivedMessageReturnedToQueue ? 'returned' : 'failed', {
   *         messageName: message.domainMessage.$name
   *       })
   *     )
   *     return {
   *       batchItemFailures: failures.map(({ message }) => ({ itemIdentifier: message.raw.messageId }))
   *     }
   *   }
   * }
   *
   * const bus = Bus.configure().withReceiver(new SqsBatchReceiver()).build()
   * export const handler: SQSHandler = event => bus.receive<SQSBatchResponse>(event)
   */
  toReceiveResult?(
    failures: ReceivedMessageFailure<TTransportMessage>[],
    batch: ReceivedBatch<TTransportMessage>
  ): TReceiveResult | Promise<TReceiveResult>
}
