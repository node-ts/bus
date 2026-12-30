import { fork } from 'node:child_process'
import { totalmem } from 'node:os'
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
  // A required check gets what the process may use, since a container counts its page cache, which building the
  // project fills, as used
  const usableMb = isRequired ? memoryLimitMb() : freeMb
  const heapMb = Math.min(
    MAX_HEAP_MB,
    Math.max(usableMb, MIN_FREE_MB) - OUTSIDE_HEAP_MB
  )
  try {
    return await runProcess(request, heapMb)
  } catch (error) {
    return { reason: NotFoundReason.Failed, description: describeError(error) }
  }
}

/**
 * The memory of the machine, or the limit of the container if that's less
 */
const memoryLimitMb = (): number =>
  Math.floor(
    // 0 when there's no limit
    Math.min(process.constrainedMemory() || Infinity, totalmem()) / BYTES_IN_MB
  )

const runProcess = async (
  request: SentMessagesRequest,
  heapMb: number
): Promise<FoundSentMessages> =>
  new Promise((resolveResult, reject) => {
    const child = fork(join(__dirname, 'find-sent-messages-process.js'), {
      execArgv: [`--max-old-space-size=${heapMb}`],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    // Not fork's `timeout`, to tell it from the SIGKILL of running out of memory. The child can't handle SIGKILL.
    let isTimedOut = false
    const timer = setTimeout(() => {
      isTimedOut = true
      child.kill('SIGKILL')
    }, TIMEOUT_MS)
    child.once('message', message => {
      resolveResult(message as FoundSentMessages)
      child.disconnect()
    })
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    // After a message this changes nothing
    child.once('exit', (exitCode, signal) => {
      clearTimeout(timer)
      resolveResult({
        reason: NotFoundReason.Failed,
        description: isTimedOut
          ? `it took more than ${TIMEOUT_MS / 1000} seconds`
          : `its process stopped (${signal ?? `exit code ${exitCode}`}), as it does when it runs out of memory`
      })
    })
    // Rejects when it has already stopped, which its exit describes
    child.send(request, () => undefined)
  })
