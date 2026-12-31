import { AggregateChange } from './aggregate-change'
import { AggregateState } from './aggregate-state'
import { DomainEvent } from './domain-event'
import { AggregateAlreadySaved } from './error'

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
 *   cancel(reason: string): void {
 *     if (this.state.status === 'awaiting-payment') {
 *       this.record(new OrderCancelled(reason), { ...this.state, status: 'cancelled' })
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
   * What has happened since it was created or loaded, which its repository publishes once it's saved
   */
  get events(): readonly TEvent[] {
    return this.#events
  }

  /**
   * Records what happened, and changes the state to match
   * @param event what happened
   * @param state all of the new state. The state stays the same if it's left out.
   * @throws AggregateAlreadySaved if a repository has saved it already, since the event would be lost
   */
  protected record(event: TEvent, state: TState = this.#state): void {
    if (this.#isClosed) {
      throw new AggregateAlreadySaved(this.constructor.name)
    }
    this.#state = state
    this.#events.push(event)
  }
}
