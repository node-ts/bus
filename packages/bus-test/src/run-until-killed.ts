import { ChildProcess, spawn, SpawnOptions } from 'node:child_process'

/**
 * Longer than any script should take to start, receive a message and stop
 */
const TIMEOUT_MS = 60_000

/**
 * Runs a script in a Node.js process of its own until that ends, such as because it runs out of memory or kills itself
 * @param script the path of the script. Node.js runs TypeScript as it is, without the syntax that needs compiling.
 * @param env environment variables to add to those of this process
 * @param onMessage called with the script's process and what it passed to `process.send()`, to answer it with `child.send()`
 * @returns its exit code, or the signal that killed it
 * @throws Error if it's still running after a minute
 * @example
 * await expect(runUntilKilled(join(__dirname, 'crash.mts'), {})).resolves.toEqual('SIGKILL')
 */
export const runUntilKilled = async (
  script: string,
  env: NodeJS.ProcessEnv,
  onMessage?: (child: ChildProcess, message: unknown) => void
): Promise<number | NodeJS.Signals> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'inherit', 'inherit', ...(onMessage ? ['ipc'] : [])]
    } as SpawnOptions)
    child.on('message', message => onMessage?.(child, message))
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${script} was still running after ${TIMEOUT_MS} ms`))
    }, TIMEOUT_MS)
    child.once('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      resolve(signal ?? code!)
    })
  })
