import { Bus, handlerFor, Transport } from '@node-ts/bus-core'
import { defineEvent } from '@node-ts/bus-messages'
import { appendFileSync } from 'node:fs'
import { silentLogger } from './crashing-service'

/**
 * What the dead letter tests publish. Nothing else handles it, as on a shared broker they'd get each other's messages.
 */
export const DeadLetterTestEvent = defineEvent(
  '@node-ts/bus-test/dead-letter-test-event'
)<{ value: string }>()

/**
 * How many dead letters a process is given, and the one it's killed during or after. The later it's killed, the more of
 * them it has replayed.
 */
const IDS_PER_PROCESS = 5
const KILL_AT = 2

/**
 * Replays dead letters until the process is killed, while it replays one of them. Call it from a script that
 * `deadLetterTests` runs, which sets the `REPLAY_*` environment variables this reads.
 * @param transport the transport of the service whose dead letters to replay
 * @example
 * // src/test/interrupted-replay.mts
 * await runInterruptedReplay(new MyTransport({ queueName: process.env.QUEUE_NAME! }))
 */
export const runInterruptedReplay = async (
  transport: Transport
): Promise<void> => {
  const { REPLAY_REPORT, REPLAY_KILL_AFTER_MS } = process.env
  const replay = transport.replayDeadLetter!.bind(transport)
  let count = 0
  transport.replayDeadLetter = async deadLetter => {
    if (++count === KILL_AT) {
      setTimeout(
        () => process.kill(process.pid, 'SIGKILL'),
        Number(REPLAY_KILL_AFTER_MS)
      )
    }
    return replay(deadLetter)
  }
  const bus = Bus.configure()
    .withLogger(() => silentLogger)
    .withTransport(transport)
    .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
    .build()
  const { deadLetters } = await bus.listDeadLetters({ limit: IDS_PER_PROCESS })
  await bus.replayDeadLetters({
    ids: deadLetters.map(({ id }) => id),
    // Written before anything else can happen, as the kill gives no chance to later
    onChanged: id => appendFileSync(REPLAY_REPORT!, `${id}\n`)
  })
}
