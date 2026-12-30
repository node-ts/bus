import {
  EndpointNotFound,
  FAILURE_HEADER,
  TransportDeadLetter
} from '@node-ts/bus-core'
import { ErrorReply } from 'redis'
import { RedisDeadLettersForbidden } from './error'
import { RedisScript, REPLAY_SCRIPT } from './redis-scripts'

/**
 * How many dead letters are read at once
 */
const PAGE_SIZE = 500

/**
 * Runs commands and scripts on the transport's connection
 */
export interface RedisCommands {
  send(command: string[]): Promise<unknown>
  runScript(
    script: RedisScript,
    keys: string[],
    args: string[]
  ): Promise<unknown>
}

/**
 * Reads, replays and removes the dead letters of one queue. Reading holds and changes nothing, and each change is one
 * command or script, so it's done or it isn't.
 */
export class RedisDeadLetters {
  /**
   * @param redis runs its commands
   * @param queueName the queue whose dead letters it's for
   * @param deadLetterKey the stream of the queue's dead letters
   * @param queueKey the stream of the queue
   */
  constructor(
    private readonly redis: RedisCommands,
    private readonly queueName: string,
    private readonly deadLetterKey: string,
    private readonly queueKey: string
  ) {}

  async *read(): AsyncGenerator<TransportDeadLetter> {
    let from = '-'
    while (true) {
      const start = from
      const page = await this.run(
        async () =>
          this.redis.send([
            'XRANGE',
            this.deadLetterKey,
            start,
            '+',
            'COUNT',
            String(PAGE_SIZE)
          ]) as Promise<[id: string, fields: string[]][]>
      )
      for (const [id, fields] of page) {
        const field = (name: string): string | undefined => {
          const index = fields.findIndex(
            (key, i) => i % 2 === 0 && key === name
          )
          return index < 0 ? undefined : fields[index + 1]
        }
        yield {
          id,
          movedFrom: { endpoint: this.queueName, isCertain: true },
          failureHeader: field(FAILURE_HEADER),
          messageId: readMessageId(field('attributes')),
          body: field('body'),
          raw: undefined
        }
      }
      if (page.length < PAGE_SIZE) {
        return
      }
      from = `(${page.at(-1)![0]}`
    }
  }

  async replay({ id }: TransportDeadLetter): Promise<boolean> {
    const replayed = await this.run(async () =>
      this.redis.runScript(
        REPLAY_SCRIPT,
        [this.deadLetterKey, this.queueKey],
        [id, FAILURE_HEADER]
      )
    )
    if (replayed === -1) {
      throw new EndpointNotFound('RedisTransport')
    }
    return replayed === 1
  }

  async remove({ id }: TransportDeadLetter): Promise<boolean> {
    return (
      (await this.run(async () =>
        this.redis.send(['XDEL', this.deadLetterKey, id])
      )) === 1
    )
  }

  /**
   * @throws RedisDeadLettersForbidden if the user isn't allowed to
   */
  private async run<T>(command: () => Promise<T>): Promise<T> {
    try {
      return await command()
    } catch (error) {
      if (error instanceof ErrorReply) {
        if (error.message.startsWith('NOPERM')) {
          throw new RedisDeadLettersForbidden(error)
        }
        // Redis answered, so it changed nothing
        Object.assign(error, { isDeadLetterUnchanged: true })
      }
      throw error
    }
  }
}

const readMessageId = (attributes: string | undefined): string | undefined => {
  try {
    return (JSON.parse(attributes ?? '{}') as { messageId?: string } | null)
      ?.messageId
  } catch {
    return undefined
  }
}
