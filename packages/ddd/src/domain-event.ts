/**
 * Something that happened to an aggregate, in the words of its own part of the business. It can be a class made with
 * `DomainEvent()`, a class of your own or a plain object.
 */
export interface DomainEvent {
  /**
   * Tells the kinds of events apart. Give it a literal type, so that the compiler can too.
   */
  readonly type: string
}

/**
 * What the constructor of an event takes: its fields, unless it has none. It's exported because `DomainEvent()` names it,
 * and may change in a minor version.
 */
export type DomainEventArguments<TFields extends object> =
  'type' extends keyof TFields
    ? [never: 'Leave `type` out of the fields. DomainEvent() sets it']
    : [keyof TFields] extends [never]
      ? []
      : {} extends TFields
        ? [fields?: TFields]
        : [fields: TFields]

/**
 * A class of events of one type, to extend with the fields that they have. `DomainEvent()` returns it.
 */
export interface DomainEventClass<TType extends string> {
  /**
   * @param fields what is known about what happened
   */
  new <TFields extends object = {}>(
    ...fields: DomainEventArguments<TFields>
  ): { readonly type: TType } & Readonly<TFields>
}

/**
 * Makes the base of a class of events, so that you only write its type and its fields. It's optional: any class or object
 * with a literal `type` is an event too.
 *
 * - Don't declare the fields again in the class: that clears them.
 * - Give each event of an aggregate a `type` of its own. Two with the same one can't be told apart.
 * - If the fields are a union type, or your library is compiled with `isolatedDeclarations`, write a class or a type of your
 *   own instead. TypeScript can't extend this one then.
 * @param type tells it apart from other events. It's usually the name of the class, which can't be used itself, since
 * minifiers change it.
 * @returns a class to extend, whose constructor takes an object with the fields
 * @example
 * class OrderPaid extends DomainEvent('OrderPaid') {}
 * class OrderCancelled extends DomainEvent('OrderCancelled')<{ reason: string }> {}
 *
 * const event = new OrderCancelled({ reason: 'Too expensive' })
 * event.type // 'OrderCancelled'
 * event.reason // 'Too expensive'
 */
export const DomainEvent = <const TType extends string>(
  type: TType
): DomainEventClass<TType> =>
  class {
    constructor(fields?: object) {
      // The type comes first when it's logged, and can't be overwritten
      Object.assign(this, { type }, fields, { type })
    }
  } as unknown as DomainEventClass<TType>
