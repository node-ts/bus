import { InMemoryPersistence } from '@node-ts/bus-core'
import { inboxTests } from './inbox-tests'
import { outboxTests } from './outbox-tests'
import { recurringMessageTests } from './recurring-message-tests'
import { scheduledMessageRoundTripTests } from './scheduled-message-round-trip-tests'
import { TransportTestInMemoryQueue } from './test/transport-test-in-memory-queue'
import { transportTests } from './transport-tests'
import { workflowKeyTests } from './workflow-key-tests'
import { workflowStateRoundTripTests } from './workflow-state-round-trip-tests'

describe('InMemoryQueue', () => {
  const queue = new TransportTestInMemoryQueue()
  transportTests(
    queue,
    queue.publishSystemMessage,
    undefined,
    queue.readAllFromDeadLetterQueue,
    { accepted: [{ 'a-b': 'x' }], refused: [{ 'a b': 'x' }] },
    // It parses a message when it's sent, not when it's read
    { parsesMessages: false }
  )
})

describe('InMemoryPersistence', () => {
  workflowStateRoundTripTests(new InMemoryPersistence())
  scheduledMessageRoundTripTests(new InMemoryPersistence())
  outboxTests(new InMemoryPersistence())
  inboxTests(new InMemoryPersistence())

  const stores = new Map<string, InMemoryPersistence>()
  const createPersistence = (store: string) => {
    const persistence = stores.get(store) ?? new InMemoryPersistence()
    stores.set(store, persistence)
    return persistence
  }
  recurringMessageTests(createPersistence)
  workflowKeyTests(createPersistence)
})
