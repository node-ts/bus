import { Message } from '@node-ts/bus-messages'
import { Logger } from '../logger'
import type { BusDependencies } from '../service-bus/bus-dependencies'
import type { WorkflowState } from '../workflow'
import { findUnrestoredValue } from './find-unrestored-value'
import { JsonSerializer } from './json-serializer'

/**
 * Warns when a bus without message types writes a value that it can't restore when it reads it back, such as a `Date`
 * in a field typed `any`, which the compiler can't see. It warns once for each message or workflow state, and only with
 * a `JsonSerializer`, since a custom serializer may restore more than JSON does.
 */
export class UnrestoredValueWarning {
  private readonly isEnabled: boolean
  private readonly warnedNames = new Set<string>()

  constructor(
    private readonly dependencies: Pick<
      BusDependencies,
      'handlerRegistry' | 'serializer' | 'hasMessageTypes'
    >,
    private readonly logger: Logger
  ) {
    this.isEnabled =
      !dependencies.hasMessageTypes &&
      dependencies.serializer instanceof JsonSerializer
  }

  /**
   * Checks a message this bus is sending. One it doesn't handle is ignored, since its receiver may have message types,
   * and so is one with a schema, which may take a `Date` and the string JSON makes of it.
   */
  checkSentMessage(message: Message): void {
    const { $name } = message
    if (
      !this.shouldCheck($name) ||
      !this.dependencies.handlerRegistry.getMessageConstructor($name) ||
      this.dependencies.handlerRegistry.getMessageSchema($name)
    ) {
      return
    }
    const value = this.find(message)
    if (value) {
      this.warn(
        $name,
        `${$name} was sent with ${value}, which JSON can't restore, and this bus handles it without message types, so its handlers get what JSON leaves, such as a string. Call withMessageTypes() with generated message types before registering its handlers, or use JSON types such as an ISO string.`
      )
    }
  }

  /**
   * Checks workflow state this bus is saving
   */
  checkSavedState(state: WorkflowState): void {
    const { $name } = state
    if (!this.shouldCheck($name)) {
      return
    }
    const value = this.find(state)
    if (value) {
      this.warn(
        $name,
        `The state of ${$name} was saved with ${value}, which JSON can't restore, and this bus has no message types, so the workflow's handlers get what JSON leaves, such as a string. Call withMessageTypes() with generated message types before registering the workflow, or use JSON types such as an ISO string.`
      )
    }
  }

  private shouldCheck(name: string): boolean {
    return this.isEnabled && !this.warnedNames.has(name)
  }

  private find(value: object): string | undefined {
    try {
      return findUnrestoredValue(value)
    } catch {
      // A getter that throws, or data nested too deeply to walk. Only a hint is lost, so it mustn't fail the send.
      return undefined
    }
  }

  private warn(name: string, text: string): void {
    this.warnedNames.add(name)
    this.logger.warn(text)
  }
}
