import { JetStreamApiError } from '@nats-io/jetstream'
import { MsgHdrs, Payload } from '@nats-io/transport-node'
import {
  EndpointNotFound,
  Logger,
  MessageNotSendable,
  Milliseconds,
  ResourcesNotProvisioned,
  sleep
} from '@node-ts/bus-core'
import { NatsSendTimedOut, NatsTransportNotConnected } from './error'
import {
  isApiError,
  isNotAnswered,
  mayPass,
  NatsTransportConnection,
  REQUEST_TIMEOUT_MS,
  RETRY_INTERVAL_MS
} from './nats-connection'

/**
 * The error of a server that is still storing another message with the same id
 */
const DUPLICATE_IN_PROCESS = 10158

/**
 * The errors for a message that's larger than the server or stream allows
 */
const TOO_LARGE = [10054, 10097]

/**
 * How long a message isn't confirmed for before that's logged
 */
const WARN_AFTER_MS: Milliseconds = 5_000

/**
 * A message to write to a stream
 */
export interface NatsWrite {
  /**
   * The `$name` of the message, for errors and logs
   */
  messageName: string
  subject: string
  body: Payload
  headers: MsgHdrs
  /**
   * Identifies this write. NATS drops another one with the same id within two minutes, so it can be tried again.
   */
  id: string
  /**
   * When NATS moves it to another subject of the stream, if it's to wait first
   */
  schedule?: { at: Date; target: string } | undefined
  /**
   * How long to try for. Without it, for as long as it takes.
   */
  timeoutMs?: Milliseconds | undefined
  /**
   * What's missing when no stream has the subject, or `address` if that was chosen by the sender of the message being replied
   * to
   */
  target: { stream: string } | 'address'
}

/**
 * Writes messages to streams, and resolves once NATS has confirmed them
 */
export class NatsPublisher {
  /**
   * @param connection the transport's connection
   * @param getLogger the transport's logger, which it only has once it's prepared
   */
  constructor(
    private readonly connection: NatsTransportConnection,
    private readonly getLogger: () => Logger
  ) {}

  /**
   * Writes a message, again until NATS confirms it
   * @throws ResourcesNotProvisioned if its stream doesn't exist
   * @throws EndpointNotFound if there's no queue at the address
   * @throws MessageNotSendable if NATS refuses it, however often it's sent
   * @throws NatsSendTimedOut if the time is up. It isn't sent after that.
   */
  async write(message: NatsWrite): Promise<void> {
    const { messageName, timeoutMs = Infinity } = message
    const startedAt = performance.now()
    const left = () => timeoutMs - (performance.now() - startedAt)
    let isWarned = false
    while (true) {
      const isUsable = await this.connection.untilUsable(
        timeoutMs === Infinity ? undefined : Math.max(0, left())
      )
      if (!isUsable || left() <= 0) {
        throw new NatsSendTimedOut(messageName, timeoutMs)
      }
      try {
        await this.publish(message, Math.min(left(), REQUEST_TIMEOUT_MS))
        return
      } catch (error) {
        await this.assertCanTryAgain(message, error)
        if (!isWarned && performance.now() - startedAt >= WARN_AFTER_MS) {
          isWarned = true
          this.getLogger().warn(
            "NATS hasn't confirmed a message yet. It's sent again until it does.",
            {
              messageName,
              // Not the error itself, whose subject can hold a return address
              error: error instanceof Error ? error.name : undefined
            }
          )
        }
      }
      await sleep(Math.max(0, Math.min(left(), RETRY_INTERVAL_MS)))
    }
  }

  private async publish(
    { subject, body, headers, id, schedule }: NatsWrite,
    timeoutMs: Milliseconds
  ): Promise<void> {
    await this.connection.client.publish(subject, body, {
      msgID: id,
      headers,
      timeout: Math.max(1, Math.ceil(timeoutMs)),
      retries: 1,
      ...(schedule && {
        schedule: { specification: schedule.at, target: schedule.target }
      })
    })
  }

  /**
   * Throws unless a message that wasn't confirmed can be tried again
   */
  private async assertCanTryAgain(
    { messageName, subject, target }: NatsWrite,
    error: unknown
  ): Promise<void> {
    if (this.connection.isClosed) {
      throw new NatsTransportNotConnected()
    }
    if (isApiError(error, ...TOO_LARGE)) {
      throw new MessageNotSendable(
        messageName,
        'NatsTransport',
        `NATS refused its size, with the error code ${(error as JetStreamApiError).code}`
      )
    }
    if (isApiError(error, DUPLICATE_IN_PROCESS)) {
      return
    }
    if (!mayPass(error)) {
      throw this.connection.explain(error)
    }
    // No server answers for a subject without a stream, but also while a cluster elects a leader
    if (isNotAnswered(error) && (await this.isMissing(subject))) {
      throw target === 'address'
        ? new EndpointNotFound('NatsTransport')
        : new ResourcesNotProvisioned('NatsTransport', [
            `NATS stream ${target.stream}`
          ])
    }
  }

  private async isMissing(subject: string): Promise<boolean> {
    try {
      const streams = await this.connection.manager.streams
        .names(subject)
        .next()
      return !streams.length
    } catch (error) {
      if (this.connection.isClosed || mayPass(error)) {
        return false
      }
      throw this.connection.explain(error)
    }
  }
}
