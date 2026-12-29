import { relationNames } from './postgres-sql'

/**
 * The table that holds the messages of every queue until they're handled
 */
export const MESSAGES_TABLE_NAME = 'transport_messages'

/**
 * The index messages are received by: the next visible message of a queue
 */
export const MESSAGES_INDEX_NAME = `${MESSAGES_TABLE_NAME}_queue_visible_at_idx`

/**
 * The table of queues that are received from, which replies are sent to
 */
export const QUEUES_TABLE_NAME = 'transport_queues'

/**
 * The table of which queues receive each message name
 */
export const SUBSCRIPTIONS_TABLE_NAME = 'transport_subscriptions'

/**
 * The table that dead-lettered messages are moved to
 */
export const DEAD_LETTERS_TABLE_NAME = 'transport_dead_letters'

/**
 * Every name the transport uses in its schema. `PostgresPersistence` refuses to store workflow state under them, so add
 * a new table or index here.
 */
export const TRANSPORT_RELATION_NAMES = relationNames(
  [
    MESSAGES_TABLE_NAME,
    QUEUES_TABLE_NAME,
    SUBSCRIPTIONS_TABLE_NAME,
    DEAD_LETTERS_TABLE_NAME
  ],
  [MESSAGES_INDEX_NAME]
)
