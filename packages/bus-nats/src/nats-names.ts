import { InvalidNatsName } from './error'

export const DEFAULT_PREFIX = 'bus'

/**
 * The most characters NATS allows in the name of a stream or consumer. Message names get the same limit, since they're
 * parts of subjects, and a request with a very long one is refused by closing the connection.
 */
const MAX_NAME_LENGTH = 255

/**
 * The most characters a prefix can have once encoded, which leaves room for the longest name that's made of it alone
 */
const MAX_PREFIX_LENGTH = MAX_NAME_LENGTH - '-dead-letters'.length

/**
 * Encodes each character as the `=XX` of its UTF-8 bytes, unless it's printable ASCII and allowed. It isn't `%XX`, since NATS
 * 2.12 can't deliver or ack the messages of a consumer with a `%` in its name.
 */
const encode = (name: string, reserved: string): string =>
  Array.from(name, character =>
    character > ' ' && character < '\x7f' && !reserved.includes(character)
      ? character
      : Array.from(
          Buffer.from(character),
          byte => `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
        ).join('')
  ).join('')

/**
 * Encodes a message's name as one token of a subject
 */
const encodeToken = (name: string): string => encode(name, '.*>%=')

/**
 * Stands between a prefix and a queue in the names of streams and consumers. Neither can have it once it's encoded, so no
 * two combinations of them get the same name, as `a-b` with `c` and `a` with `b-c` would with a `-`.
 */
const SEPARATOR = '~'

/**
 * Encodes a queue's name, or the prefix, so that it can be part of the name of a stream or consumer too
 */
const encodeName = (name: string): string =>
  encode(name, `.*>%=/\\${SEPARATOR}`)

/**
 * Whether a subject with wildcards matches every subject that another one does
 */
export const covers = (pattern: string, subject: string): boolean => {
  const patternTokens = pattern.split('.')
  const tokens = subject.split('.')
  for (const [index, patternToken] of patternTokens.entries()) {
    if (patternToken === '>') {
      return tokens.length > index
    }
    const token = tokens[index]
    if (
      token === undefined ||
      token === '>' ||
      (patternToken !== '*' && patternToken !== token)
    ) {
      return false
    }
  }
  return patternTokens.length === tokens.length
}

/**
 * The names of the streams, consumers and subjects of one queue
 */
export class NatsNames {
  /**
   * The queue's name as it's used in the names of streams, consumers and subjects
   */
  readonly queue: string
  readonly prefix: string

  readonly messagesStream: string
  readonly anyMessageSubject: string

  readonly queueStream: string
  readonly queueSubject: string
  readonly anyQueueSubject: string
  readonly anyRetrySubject: string

  readonly deadLetterStream: string
  readonly deadLetterSubject: string
  readonly anyDeadLetterSubject: string

  /**
   * The consumer of the queue in the streams of this prefix
   */
  readonly consumer: string

  /**
   * The consumer of the queue in a stream that others manage. It has the prefix, or the environments that share that stream
   * would take each other's messages.
   */
  readonly topicConsumer: string

  /**
   * What the subjects that the queue's connections get answers on start with
   */
  readonly inboxPrefix: string

  /**
   * @param queueName the name of the queue
   * @param prefix what every name starts with
   * @throws InvalidNatsName if either is empty or has half of a surrogate pair, or both are too long together
   */
  constructor(queueName: string, prefix: string) {
    this.queue = encodeName(queueName)
    this.prefix = encodeName(prefix)
    if (
      !prefix ||
      !prefix.isWellFormed() ||
      this.prefix.length > MAX_PREFIX_LENGTH
    ) {
      throw new InvalidNatsName('prefix', prefix, MAX_PREFIX_LENGTH)
    }
    const room = MAX_NAME_LENGTH - `${this.prefix}-queue${SEPARATOR}`.length
    if (!queueName || !queueName.isWellFormed() || this.queue.length > room) {
      throw new InvalidNatsName('queueName', queueName, room)
    }
    this.messagesStream = `${this.prefix}-messages`
    this.anyMessageSubject = `${this.prefix}.message.*`
    this.queueStream = this.streamOf(this.queue)
    this.queueSubject = `${this.prefix}.queue.${this.queue}`
    this.anyQueueSubject = `${this.prefix}.queue.*`
    this.anyRetrySubject = `${this.prefix}.retry.${this.queue}.*`
    this.deadLetterStream = `${this.prefix}-dead-letters`
    this.deadLetterSubject = `${this.prefix}.dead-letter.${this.queue}`
    this.anyDeadLetterSubject = `${this.prefix}.dead-letter.*`
    this.consumer = this.queue
    this.topicConsumer = `${this.prefix}${SEPARATOR}${this.queue}`
    this.inboxPrefix = `_INBOX.${this.prefix}.${this.queue}`
  }

  /**
   * The subject that a type of message is published to
   * @throws InvalidNatsName if the name is empty, too long, or has half of a surrogate pair
   */
  messageSubject(messageName: string): string {
    const token = encodeToken(messageName)
    if (
      !token ||
      !messageName.isWellFormed() ||
      token.length > MAX_NAME_LENGTH
    ) {
      throw new InvalidNatsName('message name', messageName, MAX_NAME_LENGTH)
    }
    return `${this.prefix}.message.${token}`
  }

  /**
   * The subject of the queue at a return address, or `undefined` if no queue can have that name
   */
  addressSubject(address: string): string | undefined {
    const queue = encodeName(address)
    return queue &&
      address.isWellFormed() &&
      this.streamOf(queue).length <= MAX_NAME_LENGTH
      ? `${this.prefix}.queue.${queue}`
      : undefined
  }

  /**
   * The subject on which a copy waits until it's due
   * @param id identifies the message, and has none of the characters that subjects reserve
   */
  retrySubject(id: string): string {
    return `${this.prefix}.retry.${this.queue}.${id}`
  }

  /**
   * Identifies the dead letter of a message. Several services can dead-letter the same event, and NATS drops a message with
   * the id of another in the stream, so it has the queue. That can't have a `/` once it's encoded.
   * @param id identifies the message
   */
  deadLetterId(id: string): string {
    return `${this.queue}/${id}`
  }

  /**
   * The name of the queue that a dead letter came from, by its subject
   */
  queueNameOf(deadLetterSubject: string): string {
    const encoded = deadLetterSubject.slice(
      this.anyDeadLetterSubject.length - 1
    )
    try {
      return decodeURIComponent(encoded.replaceAll('=', '%'))
    } catch {
      // Someone else published it there
      return encoded
    }
  }

  private streamOf(queue: string): string {
    return `${this.prefix}-queue${SEPARATOR}${queue}`
  }
}
