import { DomainEvent } from './domain-event'
import { IntegrationEvent } from './integration-event'

/**
 * Turns a domain event into the message that other services get. The state is the one that's saved, so if a change records
 * several events, each gets the state after the last. Put what was true when it happened in the event.
 */
export type Translate<TState, TEvent extends DomainEvent> = (
  event: TEvent,
  state: TState
) => IntegrationEvent

/**
 * The events that can have a type, including one whose own type is a union
 */
type OfType<TEvent extends DomainEvent, TType> = TEvent extends unknown
  ? TType extends TEvent['type']
    ? TEvent
    : never
  : never

/**
 * What to publish for each kind of domain event, by its `type`: a function that makes the message, or `'private'` if
 * it's nobody else's business. It doesn't compile if one is left out, or if the `type` of an event is any `string`, since
 * then nobody could tell.
 */
export type Translations<
  TState,
  TEvent extends DomainEvent
> = string extends TEvent['type']
  ? "Give the `type` of every event a literal type, as in `readonly type = 'OrderPaid'`"
  : {
      readonly [TType in TEvent['type']]:
        Translate<TState, OfType<TEvent, TType>> | 'private'
    }
