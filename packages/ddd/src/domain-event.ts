/**
 * Something that happened to an aggregate, in the words of its own part of the business. It can be a class or a plain
 * object.
 * @example
 * class OrderCancelled {
 *   readonly type = 'OrderCancelled'
 *   constructor(readonly reason: string) {}
 * }
 */
export interface DomainEvent {
  /**
   * Tells the kinds of events apart. Give it a literal type, as above, so that the compiler can too.
   */
  readonly type: string
}
