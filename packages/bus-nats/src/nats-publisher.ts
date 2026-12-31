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
  mayPass,
  NatsTransportConnection,
  REQUEST_TIMEOUT_MS,
  RETRY_INTERVAL_MS
} from './nats-connection'
import { settleWithin } from './settle-within'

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
 * How long the first try of a reply waits for its answer. The sender of the request chose where it goes, and can listen
 * there without a stream, so it's found out soon whether there is one.
 */
const FIRST_REPLY_TIMEOUT_MS: Milliseconds = 1_000

/**
 * How long a reply is tried for, unless it's stored. The queue it goes to can have a problem of its own, which mustn't hold a
 * worker of this service for good. The request is then retried or dead-lettered.
 */
const REPLY_TIMEOUT_MS: Milliseconds = 30_000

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
   * Identifies this write, so that it can be tried again: for two minutes, NATS drops another one with the same id in the
   * same stream. So it must never be that of a write that isn't a repeat.
   */
  id: string
  /**
   * When NATS moves it to another subject of the stream, if it's to wait first
   */
  schedule?: { at: Date; target: string } | undefined
  /**
   * How long to try for. Without it, that's as long as it takes, or 30 seconds for a reply.
   */
  timeoutMs?: Milliseconds | undefined
  /**
   * Until when it may be tried, on the clock of `performance.now()`, if that can change meanwhile
   */
  until?: (() => number) | undefined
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
    const { messageName, target } = message
    const startedAt = performance.now()
    const isReply = target === 'address'
    const { timeoutMs = isReply ? REPLY_TIMEOUT_MS : Infinity } = message
    const until = message.until ?? (() => startedAt + timeoutMs)
    const left = () => until() - performance.now()
    let isWarned = false
    let answerWithinMs = isReply ? FIRST_REPLY_TIMEOUT_MS : REQUEST_TIMEOUT_MS
    while (true) {
      const isUsable = await this.connection.untilUsable(
        left() === Infinity ? undefined : Math.max(0, left())
      )
      if (!isUsable || left() <= 0) {
        throw new NatsSendTimedOut(
          messageName,
          Math.round(performance.now() - startedAt)
        )
      }
      try {
        await this.publish(message, Math.min(left(), answerWithinMs))
        return
      } catch (error) {
        answerWithinMs = REQUEST_TIMEOUT_MS
        await this.assertCanTryAgain(message, error, left())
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
   * @param leftMs how long there is to find out
   */
  private async assertCanTryAgain(
    { messageName, subject, target }: NatsWrite,
    error: unknown,
    leftMs: Milliseconds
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
    // That it got no answer doesn't tell why. The server only says so at once if nobody has the subject, and not if someone
    // who doesn't store messages listens on it, such as a monitoring tool. A cluster that elects a leader doesn't answer either.
    if (await this.isMissing(subject, leftMs)) {
      throw target === 'address'
        ? new EndpointNotFound('NatsTransport')
        : new ResourcesNotProvisioned('NatsTransport', [
            `NATS stream ${target.stream}`
          ])
    }
  }

  /**
   * Whether the server says that no stream has a subject
   */
  private async isMissing(
    subject: string,
    leftMs: Milliseconds
  ): Promise<boolean> {
    if (!this.connection.isUsable || leftMs <= 0) {
      return false
    }
    const asking = this.askIfMissing(subject)
    if (leftMs === Infinity) {
      return asking
    }
    let isMissing = false
    await settleWithin(
      asking.then(answer => {
        isMissing = answer
      }),
      leftMs
    )
    return isMissing
  }

  private async askIfMissing(subject: string): Promise<boolean> {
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
