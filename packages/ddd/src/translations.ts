import { DomainEvent } from './domain-event'
import { IntegrationEvent } from './integration-event'

/**
 * Turns a domain event into the message that other services get
 */
export type Translate<TState, TEvent extends DomainEvent> = (
  event: TEvent,
  state: TState
) => IntegrationEvent

/**
 * What to publish for each kind of domain event, by its `type`: a function that makes the message, or `'private'` if
 * it's nobody else's business. It doesn't compile if one is left out.
 */
export type Translations<TState, TEvent extends DomainEvent> = {
  readonly [TType in TEvent['type']]:
    Translate<TState, Extract<TEvent, { type: TType }>> | 'private'
}
