import { Message } from '@node-ts/bus-messages'
import { Logger } from '../logger'
import { fromFailureHeader } from '../recoverability'
import { MessageSerializer } from '../serialization'
import { EndpointNotFound, Transport, TransportDeadLetter } from '../transport'
import { readOr } from '../util/error-text'
import {
  DeadLetter,
  DeadLetterError,
  DeadLetterList,
  OtherDeadLetters
} from './dead-letter'
import {
  DeadLettersSelection,
  ListDeadLettersOptions
} from './dead-letters-options'
import {
  DeadLettersIncomplete,
  DeadLettersNotSupported,
  DeadLettersOptionsInvalid
} from './error'

const DEFAULT_LIST_LIMIT = 100

/**
 * The most dead letters replayed or removed at once. RabbitMQ and SQS hide the queue from others meanwhile.
 */
const MAX_CHANGED = 1_000

/**
 * The most other services that are named, since a sender can make up any number of them
 */
const MAX_OTHERS = 20

const MAX_TEXT_LENGTH = 1_000

type DeadLetterTransport = Transport<unknown> &
  Required<
    Pick<
      Transport<unknown>,
      'readDeadLetters' | 'replayDeadLetter' | 'removeDeadLetter'
    >
  >

/**
 * Reads a text that came from the broker, where a sender may have put anything
 */
const textOf = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value.length > MAX_TEXT_LENGTH
      ? `${value.slice(0, MAX_TEXT_LENGTH - 1)}…`
      : value
    : undefined

/**
 * What the `bus-failure` of a dead letter says, once each field is checked
 */
const readFailure = (
  header: unknown
): {
  endpoint?: string | undefined
  failedAt?: Date | undefined
  failedAttempts?: number | undefined
  error?: DeadLetterError | undefined
} => {
  const failure = fromFailureHeader(header) as
    Record<string, unknown> | undefined
  if (!failure) {
    return {}
  }
  const { endpoint, failedAt, failedAttempts } = failure
  const error = failure.error as Record<string, unknown> | null
  const time = new Date(typeof failedAt === 'string' ? failedAt : NaN)
  return {
    endpoint: typeof endpoint === 'string' ? endpoint : undefined,
    failedAt: Number.isNaN(time.getTime()) ? undefined : time,
    failedAttempts:
      Number.isSafeInteger(failedAttempts) && (failedAttempts as number) >= 0
        ? (failedAttempts as number)
        : undefined,
    error: {
      name: textOf(error?.name) ?? 'Error',
      message: textOf(error?.message) ?? ''
    }
  }
}

/**
 * Decides whose a dead letter is, which is the only place that's decided. What the broker recorded comes first. If a
 * sender could have written that, and the failure names another service, nobody can tell.
 * @returns the name of a service's queue, or `undefined` if it can't be told
 */
const ownerOf = ({
  movedFrom,
  failureHeader
}: TransportDeadLetter): string | undefined => {
  const { endpoint } = readFailure(failureHeader)
  if (!movedFrom) {
    return endpoint
  }
  return movedFrom.isCertain ||
    endpoint === undefined ||
    endpoint === movedFrom.endpoint
    ? movedFrom.endpoint
    : undefined
}

const assertDate = (name: string, date: Date | undefined): void => {
  if (
    date !== undefined &&
    !(date instanceof Date && !Number.isNaN(date.getTime()))
  ) {
    throw new DeadLettersOptionsInvalid(
      `${name} isn't a valid Date`,
      `Pass ${name} as a Date, or leave it out.`
    )
  }
}

const describeOthers = (
  others: Map<string | undefined, number>
): OtherDeadLetters[] => {
  const unknown = others.get(undefined) ?? 0
  const named = [...others]
    .filter((other): other is [string, number] => other[0] !== undefined)
    .sort(([, a], [, b]) => b - a)
  const rest = named
    .slice(MAX_OTHERS)
    .reduce((total, [, count]) => total + count, 0)
  return [
    ...named.slice(0, MAX_OTHERS).map(([endpoint, count]) => ({
      kind: 'endpoint' as const,
      endpoint: textOf(endpoint)!,
      count
    })),
    ...(rest ? [{ kind: 'rest' as const, count: rest }] : []),
    ...(unknown ? [{ kind: 'unknown' as const, count: unknown }] : [])
  ]
}

/**
 * Lets an operator act on the dead letters of a bus' service, as the methods of `BusInstance` describe. It decides whose a
 * dead letter is, which are chosen and what's shown of them. The transport only reads them and changes the one it's given.
 */
export class DeadLetters {
  constructor(
    private readonly transport: Transport<any>,
    private readonly messageSerializer: MessageSerializer,
    private readonly logger: Logger
  ) {}

  /**
   * Checks the transport before it's connected
   * @throws DeadLettersNotSupported if it can't read its dead letters
   */
  assertSupported(): void {
    this.supportedTransport()
  }

  async list({
    ids,
    messageName,
    failedAfter,
    failedBefore,
    limit = DEFAULT_LIST_LIMIT,
    signal
  }: ListDeadLettersOptions): Promise<DeadLetterList> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new DeadLettersOptionsInvalid(
        "limit isn't a whole number of 1 or more",
        'Pass a limit of 1 or more, or leave it out to get up to 100.'
      )
    }
    assertDate('failedAfter', failedAfter)
    assertDate('failedBefore', failedBefore)

    const transport = this.supportedTransport()
    const wanted = ids && new Set(ids)
    const foundIds = new Set<string>()
    const others = new Map<string | undefined, number>()
    let found: DeadLetter[] = []
    let incomplete = false
    let more = false
    signal?.throwIfAborted()
    // Reading one more than the limit says whether there are more
    for await (const raw of transport.readDeadLetters({
      ids,
      onIncomplete: () => (incomplete = true)
    })) {
      signal?.throwIfAborted()
      const owner = ownerOf(raw)
      if (owner !== transport.endpointName) {
        others.set(owner, (others.get(owner) ?? 0) + 1)
        continue
      }
      if (wanted?.has(raw.id)) {
        foundIds.add(raw.id)
      } else if (wanted && !wanted.has(raw.messageId as string)) {
        continue
      }
      const deadLetter = this.describe(raw)
      const { failedAt } = deadLetter
      if (
        (messageName !== undefined && deadLetter.messageName !== messageName) ||
        (failedAfter && !(failedAt && failedAt >= failedAfter)) ||
        (failedBefore && !(failedAt && failedAt < failedBefore))
      ) {
        continue
      }
      // A messageId may turn out to be another's id, so nothing is left out until all of them were seen
      if (!wanted && found.length === limit) {
        more = true
        break
      }
      found.push(deadLetter)
      if (wanted && foundIds.size === wanted.size) {
        break
      }
    }
    if (wanted) {
      found = found.filter(
        ({ id, messageId }) => wanted.has(id) || !foundIds.has(messageId!)
      )
      more = found.length > limit
    }
    return {
      endpoint: transport.endpointName,
      deadLetters: found.slice(0, limit),
      more,
      incomplete,
      others: describeOthers(others)
    }
  }

  async replay(selection: DeadLettersSelection): Promise<string[]> {
    return this.change('replay', selection)
  }

  async remove(selection: DeadLettersSelection): Promise<string[]> {
    return this.change('remove', selection)
  }

  /**
   * Changes one dead letter at a time, so that whatever stops it leaves at most one in doubt
   */
  private async change(
    action: 'replay' | 'remove',
    { ids, signal, onChanging }: DeadLettersSelection
  ): Promise<string[]> {
    if (ids.length > MAX_CHANGED) {
      throw new DeadLettersOptionsInvalid(
        `${ids.length} ids were given, and the most is ${MAX_CHANGED}`,
        `Change up to ${MAX_CHANGED} dead letters at once. Check that those you replayed are handled before you replay more.`
      )
    }
    const transport = this.supportedTransport()
    const left = new Set(ids)
    const changed: string[] = []
    let inHand: string | undefined
    try {
      if (left.size && !signal?.aborted) {
        for await (const deadLetter of transport.readDeadLetters({
          ids: [...left]
        })) {
          if (signal?.aborted) {
            break
          }
          const { id } = deadLetter
          if (
            ownerOf(deadLetter) !== transport.endpointName ||
            !left.delete(id)
          ) {
            continue
          }
          onChanging?.(id)
          inHand = id
          const isChanged = await (action === 'replay'
            ? transport.replayDeadLetter(deadLetter)
            : transport.removeDeadLetter(deadLetter))
          inHand = undefined
          if (isChanged) {
            changed.push(id)
          }
          if (!left.size) {
            break
          }
        }
      }
    } catch (error) {
      const inDoubt = isUnchanged(error) ? undefined : inHand
      this.logChanged(action, changed, inDoubt)
      const cause =
        error instanceof EndpointNotFound
          ? new EndpointNotFound(
              error.transportName,
              error.transportError,
              transport.endpointName
            )
          : error
      throw changed.length || inDoubt !== undefined
        ? new DeadLettersIncomplete(action, changed, inDoubt, cause)
        : cause
    }
    this.logChanged(action, changed)
    return changed
  }

  private logChanged(
    action: 'replay' | 'remove',
    ids: string[],
    inDoubt?: string
  ): void {
    this.logger.info(
      action === 'replay' ? 'Replayed dead letters' : 'Removed dead letters',
      { count: ids.length, ids, inDoubt }
    )
  }

  /**
   * Takes what may be shown of a dead letter
   */
  private describe({
    id,
    messageId,
    body,
    failureHeader
  }: TransportDeadLetter): DeadLetter {
    const { failedAt, failedAttempts, error } = readFailure(failureHeader)
    return {
      id,
      messageId: textOf(messageId),
      messageName: textOf(this.readName(body)),
      failedAt,
      failedAttempts,
      error
    }
  }

  private readName(body: string | undefined): unknown {
    return readOr(
      () =>
        body === undefined
          ? undefined
          : (this.messageSerializer.deserialize(body) as Message | null)?.$name,
      undefined
    )
  }

  private supportedTransport(): DeadLetterTransport {
    const { transport } = this
    if (
      !transport.readDeadLetters ||
      !transport.replayDeadLetter ||
      !transport.removeDeadLetter
    ) {
      throw new DeadLettersNotSupported(transport.constructor.name)
    }
    return transport as DeadLetterTransport
  }
}

/**
 * Whether an error says that the dead letter in hand is as it was
 */
const isUnchanged = (error: unknown): boolean =>
  error instanceof EndpointNotFound ||
  (error as { isDeadLetterUnchanged?: unknown } | undefined)
    ?.isDeadLetterUnchanged === true
