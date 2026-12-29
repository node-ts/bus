import { createInterface } from 'node:readline/promises'

/**
 * How the command line talks to the person running it, so that tests can answer its questions
 */
export interface Terminal {
  /**
   * Whether there's someone to answer questions
   */
  readonly isInteractive: boolean
  /**
   * Writes a line to stdout
   */
  log(message: string): void
  /**
   * Writes a line to stderr
   */
  error(message: string): void
  /**
   * Asks a question
   * @returns the answer, or `undefined` if the person pressed Ctrl+C or Ctrl+D instead
   */
  ask(question: string): Promise<string | undefined>
}

/**
 * The terminal that the process runs in
 */
export const processTerminal: Terminal = {
  isInteractive: !!process.stdin.isTTY && !!process.stdout.isTTY,
  log: message => console.log(message),
  error: message => console.error(message),
  ask: async question => {
    const readline = createInterface({
      input: process.stdin,
      output: process.stdout
    })
    const closed = new AbortController()
    // Ctrl+C and Ctrl+D close it without answering the question
    readline.once('close', () => closed.abort())
    try {
      return await readline.question(question, { signal: closed.signal })
    } catch (error) {
      if (closed.signal.aborted) {
        return undefined
      }
      throw error
    } finally {
      readline.close()
    }
  }
}
