import { AggregateChange } from './aggregate-change'
import { AggregateState } from './aggregate-state'
import { DomainEvent } from './domain-event'
import { AggregateAlreadySaved, AggregateIdChanged } from './error'
import { ChangeableKey, StateChanges } from './state-changes'

/**
 * Stops an aggregate from recording events, once a repository has read those it has. Nothing would save or publish
 * another. It ignores what isn't an `Aggregate`, such as what a function returned.
 * @internal
 */
export let closeAggregate: (aggregate: object) => void

/**
 * An optional base for an aggregate that's a class. Give it a method for each thing the business does with it, which
 * checks the rules and calls `record()`. An aggregate can be a set of plain functions instead.
 * @example
 * class Order extends Aggregate<OrderState, OrderEvent> {
 *   cancel({ reason }: { reason: string }): void {
 *     if (this.state.status === 'awaiting-payment') {
 *       this.record(new OrderCancelled({ reason }), { status: 'cancelled' })
 *     } else if (this.state.status === 'paid') {
 *       this.record(new CancellationRefused())
 *     }
 *   }
 * }
 */
export abstract class Aggregate<
  TState extends AggregateState,
  TEvent extends DomainEvent
> implements AggregateChange<TState, TEvent> {
  #state: TState
  readonly #events: TEvent[] = []
  #isClosed = false

  static {
    closeAggregate = aggregate => {
      if (#isClosed in aggregate) {
        aggregate.#isClosed = true
      }
    }
  }

  /**
   * @param state the state it was saved with, or that a new one starts with
   */
  constructor(state: TState) {
    this.#state = state
  }

  /**
   * Its state now. To change it, call `record()`.
   */
  get state(): TState {
    return this.#state
  }

  /**
   * What has happened since it was created or loaded, which its repository returns once it's saved, or publishes
   */
  get events(): readonly TEvent[] {
    return this.#events
  }

  /**
   * Records what happened, and changes the state to match
   * @param event what happened
   * @param changes the fields that change, and their new values. The others stay as they are. A field that's an object or an
   * array is replaced as a whole. `undefined` removes an optional field. The `id` can't change. In a generic base class,
   * whose state is a type parameter, the compiler can't check them, so call it in the classes that extend that.
   * @throws AggregateAlreadySaved if a repository has saved it already, since the event would be lost
   * @throws AggregateIdChanged if the changes have another `id`
   * @example
   * this.record(new OrderPaid(), { status: 'paid' })
   */
  protected record<TKey extends ChangeableKey<TState> = never>(
    event: TEvent,
    changes?: StateChanges<TState, TKey>
  ): void {
    if (this.#isClosed) {
      throw new AggregateAlreadySaved(this.constructor.name)
    }
    if (changes) {
      this.#state = this.#withChanges(changes)
    }
    this.#events.push(event)
  }

  /**
   * @returns a new state, so that nobody who has the last one sees it change
   */
  #withChanges(changes: object): TState {
    const state = { ...this.#state, ...changes }
    if (state.id !== this.#state.id) {
      throw new AggregateIdChanged(this.constructor.name)
    }
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) {
        // Left out, as in a state that never had it. A database would lose the difference.
        delete state[key as keyof TState]
      }
    }
    return state
  }
}
