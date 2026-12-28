import { Bus, BusInstance, handlerFor, Transport } from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { EventEmitter, once } from 'node:events'
import {
  ABANDONED_MESSAGE_LIMIT,
  CRASHING_VALUE,
  CrashTestCommand,
  silentLogger
} from './crashing-service'
import { runUntilKilled } from './run-until-killed'
import { DeadLetteredMessage } from './transport-tests'

const HEADER = 'x-crash-test'

/**
 * A message read from a transport's dead letter queue, with its native headers
 */
export interface DeadLetteredMessageWithHeaders extends DeadLetteredMessage {
  headers: Record<string, unknown>
}

/**
 * A suite of tests of a message that kills the process that handles it, for a transport that reports
 * `abandonedDeliveries` and implements `setAside()`. It runs a script that's killed until the message has used up its
 * attempts, then checks that the next process dead-letters it without handling it, and that messages which were being
 * handled beside it aren't dead-lettered.
 * @param createTransport Creates a transport that reads the queue it's given. If it hides a message while it's handled,
 * that should take 3 seconds, or the suite takes too long.
 * @param script the path of a script that calls `runCrashingService` with such a transport, for the queue in the
 * `QUEUE_NAME` environment variable, and the concurrency in `CONCURRENCY`
 * @param env other environment variables the script needs
 * @param readAllFromDeadLetterQueue A callback that waits for a message to be dead-lettered by a queue, then reads and
 * deletes all its dead letters
 */
export const transportCrashTests = (
  createTransport: (queueName: string) => Transport,
  script: string,
  env: NodeJS.ProcessEnv,
  readAllFromDeadLetterQueue: (
    queueName: string
  ) => Promise<DeadLetteredMessageWithHeaders[]>
): void => {
  jest.setTimeout(180_000)

  describe.each([
    ['one at a time', 1],
    ['with others that are handled at the same time', 5]
  ])(
    'when a message kills every process that handles it, %s',
    (_name, concurrency) => {
      const queueName = `@node-ts/bus-test-crash-${concurrency}`
      const crashing = CrashTestCommand({ value: CRASHING_VALUE })
      const attributes: MessageAttributes = {
        messageId: 'crashing-id',
        correlationId: 'crashing-correlation',
        attributes: { tenant: 'a' },
        stickyAttributes: { workflowId: 'b' }
      }
      const neighbours = Array.from(
        { length: concurrency - 1 },
        (_, index) => `neighbour-${index}`
      )
      const exits: unknown[] = []
      const handled: string[] = []
      const events = new EventEmitter()
      let bus: BusInstance
      let deadLetters: DeadLetteredMessageWithHeaders[]

      beforeAll(async () => {
        bus = Bus.configure()
          .withLogger(() => silentLogger)
          .withTransport(createTransport(queueName))
          .withConcurrency(concurrency)
          .withAbandonedMessageLimit(ABANDONED_MESSAGE_LIMIT)
          .withMiddleware({
            outgoing: async (context, next) => {
              context.headers[HEADER] = 'kept'
              await next()
            }
          })
          .withHandler(
            handlerFor(CrashTestCommand, ({ value }) => {
              handled.push(value)
              events.emit(value)
            })
          )
          .withAutoProvision()
          .build()
        await bus.initialize()
        await Promise.all([
          bus.send(crashing, attributes),
          ...neighbours.map(async value =>
            bus.send(CrashTestCommand({ value }))
          )
        ])
        for (let run = 0; run < ABANDONED_MESSAGE_LIMIT; run++) {
          exits.push(
            await runUntilKilled(script, {
              ...env,
              QUEUE_NAME: queueName,
              CONCURRENCY: String(concurrency)
            })
          )
        }
        // Without this, waiting for the dead letter would hide why the script failed
        expect(exits).toEqual(Array(ABANDONED_MESSAGE_LIMIT).fill('SIGKILL'))
        await bus.start()
        deadLetters = await readAllFromDeadLetterQueue(queueName)
        const isWorking = once(events, 'after')
        await bus.send(CrashTestCommand({ value: 'after' }))
        await isWorking
      })

      afterAll(async () => bus.dispose())

      it('should be handled once by each process until its attempts are used up', () => {
        expect(exits).toEqual(Array(ABANDONED_MESSAGE_LIMIT).fill('SIGKILL'))
      })

      it('should not be handled again', () => {
        expect(handled).not.toContain(CRASHING_VALUE)
      })

      it('should dead-letter it alone, as it was sent', () => {
        expect(
          deadLetters.map(
            ({ message }) => (message as Message & { value: string }).value
          )
        ).toEqual([CRASHING_VALUE])
        const [deadLetter] = deadLetters
        expect(JSON.stringify(deadLetter.message)).toEqual(
          JSON.stringify(crashing)
        )
        expect(deadLetter.attributes).toMatchObject(attributes)
        expect(deadLetter.headers).toMatchObject({ [HEADER]: 'kept' })
      })

      it('should say why in its failure, without counting a failed attempt', () => {
        const { failure } = deadLetters[0]
        expect(failure).toMatchObject({
          error: { name: 'MessageAbandoned' },
          failedAttempts: 0,
          messageId: attributes.messageId
        })
        expect(failure!.error.message).toContain(
          `delivered ${ABANDONED_MESSAGE_LIMIT} times in a row`
        )
      })
    }
  )
}
