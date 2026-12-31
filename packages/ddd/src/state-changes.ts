/**
 * The fields of a union type whose type isn't the same in each member, such as the one that tells them apart. There are none
 * if it isn't a union.
 */
type DifferingKeys<TState, TMember = TState> = TMember extends unknown
  ? {
      [TKey in keyof TState]-?: [TState[TKey]] extends [
        TMember[TKey & keyof TMember]
      ]
        ? never
        : TKey
    }[keyof TState]
  : never

type KeysOfEach<TState> = TState extends unknown ? keyof TState : never

/**
 * All the fields of one member of a union, and `undefined` for those that only others have
 */
type WholeMember<TState, TMember = TState> = TMember extends unknown
  ? Omit<TMember, 'id'> & {
      readonly [TKey in Exclude<KeysOfEach<TState>, keyof TMember>]: undefined
    }
  : never

/**
 * The fields of an aggregate's state that can change by themselves: all but its `id`, and in a union type those that are
 * the same in each member. It's exported because `record()` names it, and may change in a minor version.
 */
export type ChangeableKey<TState> = Exclude<
  keyof TState,
  'id' | DifferingKeys<TState>
>

/**
 * What `record()` takes: the fields of the state that change. Only an optional field can be `undefined`, which removes it.
 *
 * If the state is a union type, a change from one member to another has all the fields of the new one, and `undefined` for
 * those that it doesn't have.
 *
 * It's exported because `record()` names it, and may change in a minor version.
 */
export type StateChanges<TState, TKey extends keyof TState> =
  | {
      // Not a Partial, since without `exactOptionalPropertyTypes` that takes undefined for a field that isn't optional
      readonly [TChanged in TKey]: {} extends Pick<TState, TChanged>
        ? TState[TChanged] | undefined
        : TState[TChanged]
    }
  | ([DifferingKeys<TState>] extends [never] ? never : WholeMember<TState>)
