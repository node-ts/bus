import { Logger } from '@node-ts/bus-core'
import { EventEmitter } from 'node:events'

/**
 * Emits each message that's logged
 */
export class EventLogger extends EventEmitter implements Logger {
  readonly warnings: string[] = []
  readonly errors: { message: string; meta?: object }[] = []
  debug = (): void => undefined
  trace = (): void => undefined
  info = (): void => undefined
  warn = (message: string): void => {
    this.warnings.push(message)
    this.emit('logged', message)
  }
  error = (message: string, meta?: object): void => {
    this.errors.push({ message, meta })
    this.emit('logged', message)
  }
  fatal = (): void => undefined

  /**
   * Resolves once a warning or an error with the given text is logged
   */
  async logged(text: string): Promise<void> {
    return new Promise(resolve => {
      const listener = (message: string) => {
        if (message.includes(text)) {
          this.off('logged', listener)
          resolve()
        }
      }
      this.on('logged', listener)
    })
  }
}
