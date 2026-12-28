import { ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

/**
 * Longer than any script should take to do its next step
 */
const TIMEOUT_MS = 15_000

/**
 * A script that runs in a Node.js process of its own, to send real signals to. It imports the built package, so run
 * `pnpm build` after changing the code.
 */
export class ServiceProcess {
  /**
   * What it printed, a line each
   */
  readonly output: string[] = []
  private readonly child: ChildProcess
  private readonly ended: Promise<number | NodeJS.Signals>
  private onLine: () => void = () => undefined

  /**
   * @param script the path of the script. Node.js runs TypeScript as it is, without the syntax that needs compiling.
   * @param args its arguments
   */
  constructor(script: string, ...args: string[]) {
    this.child = spawn(process.execPath, [script, ...args], {
      stdio: ['ignore', 'pipe', 'inherit']
    })
    createInterface({ input: this.child.stdout! }).on('line', line => {
      this.output.push(line)
      this.onLine()
    })
    // Emitted once it has ended and its output has been read
    this.ended = new Promise(resolve =>
      this.child.once('close', (code, signal) => resolve(signal ?? code!))
    )
  }

  /**
   * Waits until it has printed a line
   * @param line the whole line, or what it matches
   * @throws Error if it ends first, or doesn't within 15 seconds
   */
  async printed(line: string | RegExp): Promise<void> {
    const hasPrinted = new Promise<true>(resolve => {
      this.onLine = () => {
        if (
          this.output.some(printed =>
            line instanceof RegExp ? line.test(printed) : printed === line
          )
        ) {
          resolve(true)
        }
      }
      this.onLine()
    })
    const ending = this.ended.then(() => false)
    if (!(await this.inTime(Promise.race([hasPrinted, ending]), `${line}`))) {
      throw new Error(`It ended without printing "${line}": ${this.output}`)
    }
  }

  /**
   * Sends it a signal
   */
  signal(signal: NodeJS.Signals): void {
    this.child.kill(signal)
  }

  /**
   * Waits until it ends
   * @returns its exit code, or the signal that killed it
   * @throws Error if it hasn't within 15 seconds, in which case it's killed
   */
  async end(): Promise<number | NodeJS.Signals> {
    return this.inTime(this.ended, 'the end')
  }

  private async inTime<T>(promise: Promise<T>, what: string): Promise<T> {
    let timeout: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        this.child.kill('SIGKILL')
        reject(new Error(`Waited too long for ${what}: ${this.output}`))
      }, TIMEOUT_MS)
    })
    return Promise.race([promise, late]).finally(() => clearTimeout(timeout))
  }
}
