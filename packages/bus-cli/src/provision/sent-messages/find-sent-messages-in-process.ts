import { fork } from 'node:child_process'
import { join, resolve } from 'node:path'
import { describeError } from '../../bus-command'
import { mayHaveSource } from './find-module-source'
import {
  FindSentMessages,
  findSentMessages,
  FoundSentMessages,
  NotFoundReason,
  SentMessagesRequest
} from './find-sent-messages'

const BYTES_IN_MB = 1024 * 1024

/**
 * What must be free to read the source of even a small service, which takes about 300 MB
 */
const MIN_FREE_MB = 450

/**
 * What a process takes on top of its heap
 */
const OUTSIDE_HEAP_MB = 160

/**
 * The most heap that's ever needed. A project of 1,500 handlers takes less than 1 GB.
 */
const MAX_HEAP_MB = 4096

const TIMEOUT_MS = 120_000

/**
 * Finds the messages that the code of a bus sends in a process of its own, with a limit on its memory and time. So
 * whatever happens to it, provisioning goes on.
 */
export const findSentMessagesInProcess: FindSentMessages = async (
  request,
  { isRequired }
) => {
  if (!mayHaveSource(resolve(request.cwd, request.modulePath))) {
    // Only finds that there's none
    return findSentMessages(request)
  }
  const freeMb = Math.floor(process.availableMemory() / BYTES_IN_MB)
  if (freeMb < MIN_FREE_MB && !isRequired) {
    return {
      reason: NotFoundReason.Failed,
      description: `only ${freeMb} MB of memory is free, and it needs ${MIN_FREE_MB} MB`
    }
  }
  const heapMb = Math.min(
    MAX_HEAP_MB,
    Math.max(freeMb, MIN_FREE_MB) - OUTSIDE_HEAP_MB
  )
  try {
    return await runProcess(request, heapMb)
  } catch (error) {
    return { reason: NotFoundReason.Failed, description: describeError(error) }
  }
}

const runProcess = async (
  request: SentMessagesRequest,
  heapMb: number
): Promise<FoundSentMessages> =>
  new Promise((resolveResult, reject) => {
    const child = fork(join(__dirname, 'find-sent-messages-process.js'), {
      execArgv: [`--max-old-space-size=${heapMb}`],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      timeout: TIMEOUT_MS,
      killSignal: 'SIGTERM'
    })
    child.once('message', message => {
      resolveResult(message as FoundSentMessages)
      child.disconnect()
    })
    child.once('error', reject)
    // After a message this changes nothing
    child.once('exit', (exitCode, signal) =>
      resolveResult({
        reason: NotFoundReason.Failed,
        description:
          signal === 'SIGTERM'
            ? `it took more than ${TIMEOUT_MS / 1000} seconds`
            : `its process stopped (${signal ?? `exit code ${exitCode}`}), as it does when it runs out of memory`
      })
    )
    // Rejects when it has already stopped, which its exit describes
    child.send(request, () => undefined)
  })
