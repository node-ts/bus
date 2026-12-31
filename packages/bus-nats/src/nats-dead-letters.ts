import { StoredMsg } from '@nats-io/jetstream'
import {
  EndpointNotFound,
  FAILURE_HEADER,
  MessageNotSendable,
  TransportDeadLetter,
  TransportDeadLetters
} from '@node-ts/bus-core'
import { NatsPermissionDenied } from './error'
import {
  isApiError,
  isNotFound,
  NatsTransportConnection
} from './nats-connection'
import {
  headerOf,
  readAttributes,
  readHeaders,
  toRetryHeaders
} from './nats-message-format'
import { NatsNames } from './nats-names'
import { NatsPublisher } from './nats-publisher'

/**
 * The error of a stream that has no message with a sequence. It's also that of some other failures.
 */
const MESSAGE_DELETE_FAILED = 10057
const SEQUENCE_NOT_FOUND = 10043

/**
 * Reads, replays and removes the dead letters of this prefix. Reading holds and changes nothing. A replay copies the dead
 * letter before it deletes it, and NATS drops a second copy, so two operators don't repeat any.
 */
export class NatsDeadLetters implements TransportDeadLetters {
  /**
   * @param connection the transport's connection
   * @param publisher writes the copies
   * @param names the names of the queue's streams and subjects
   */
  constructor(
    private readonly connection: NatsTransportConnection,
    private readonly publisher: NatsPublisher,
    private readonly names: NatsNames
  ) {}

  async *read(): AsyncGenerator<TransportDeadLetter<StoredMsg>> {
    const { deadLetterStream: stream, anyDeadLetterSubject } = this.names
    // New ones that keep arriving would otherwise keep it reading
    const { state } = await this.connection.callApi(async manager =>
      manager.streams.info(stream)
    )
    let seq = state.first_seq
    while (seq <= state.last_seq) {
      const message = await this.connection.nextMessage(
        stream,
        seq,
        anyDeadLetterSubject
      )
      if (!message || message.seq > state.last_seq) {
        return
      }
      const headers = readStoredHeaders(message)
      yield {
        id: String(message.seq),
        movedFrom: this.names.queueNameOf(message.subject),
        failureHeader: headerOf(headers, FAILURE_HEADER),
        messageId: readAttributes(headers).messageId,
        body: message.string(),
        raw: message
      }
      seq = message.seq + 1
    }
  }

  async replay(deadLetter: TransportDeadLetter): Promise<boolean> {
    const { raw } = deadLetter as TransportDeadLetter<StoredMsg>
    try {
      if (!(await this.isThere(raw))) {
        return false
      }
      const headers = toRetryHeaders(
        readStoredHeaders(raw),
        raw.data,
        undefined,
        this.connection.maxPayload
      )
      if (!headers) {
        throw new MessageNotSendable(
          'a dead letter',
          'NatsTransport',
          `a copy of it is larger than the server's max_payload of ${this.connection.maxPayload} bytes`,
          'Raise max_payload in the configuration of the NATS server, then replay it.'
        )
      }
      if (
        !(await this.connection.findStreams(this.names.queueSubject)).length
      ) {
        throw new EndpointNotFound('NatsTransport')
      }
      await this.publisher.write({
        messageName: 'a dead letter',
        subject: this.names.queueSubject,
        body: raw.data,
        headers,
        // The same for everyone who replays it
        id: `${this.names.deadLetterStream}:${raw.seq}:${raw.timestamp}`,
        target: 'address'
      })
    } catch (error) {
      throw markUnchanged(error)
    }
    return this.delete(raw)
  }

  async remove(deadLetter: TransportDeadLetter): Promise<boolean> {
    try {
      return await this.delete(
        (deadLetter as TransportDeadLetter<StoredMsg>).raw
      )
    } catch (error) {
      throw markUnchanged(error)
    }
  }

  /**
   * @returns whether it was there to delete
   */
  private async delete(raw: StoredMsg): Promise<boolean> {
    try {
      return await this.connection.callApi(async manager =>
        manager.streams.deleteMessage(this.names.deadLetterStream, raw.seq)
      )
    } catch (error) {
      if (
        isApiError(error, SEQUENCE_NOT_FOUND, MESSAGE_DELETE_FAILED) &&
        !(await this.isThere(raw))
      ) {
        return false
      }
      throw error
    }
  }

  /**
   * Whether a dead letter hasn't been replayed or removed meanwhile, nor its stream created again
   */
  private async isThere({ seq, timestamp }: StoredMsg): Promise<boolean> {
    const message = await this.connection.callApi(async manager =>
      manager.streams.getMessage(this.names.deadLetterStream, { seq })
    )
    return message?.timestamp === timestamp
  }
}

/**
 * Reads the headers of a dead letter, or none if the client can't, so that one doesn't hide the others. The transport can read
 * those it wrote, but anyone who may publish to the stream can add some.
 */
const readStoredHeaders = (message: StoredMsg): Map<string, string[]> => {
  try {
    return readHeaders(message.header)
  } catch {
    return new Map()
  }
}

/**
 * Tells the bus that a dead letter is as it was, if the server answered, or the transport refused
 */
const markUnchanged = (error: unknown): unknown => {
  const isAnswer =
    error instanceof EndpointNotFound ||
    error instanceof MessageNotSendable ||
    error instanceof NatsPermissionDenied ||
    isNotFound(error)
  return isAnswer
    ? Object.assign(error as Error, { isDeadLetterUnchanged: true })
    : error
}
