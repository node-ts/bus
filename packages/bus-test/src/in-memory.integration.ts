import { InMemoryPersistence } from '@node-ts/bus-core'
import { inboxTests } from './inbox-tests'
import { outboxTests } from './outbox-tests'
import { scheduledMessageRoundTripTests } from './scheduled-message-round-trip-tests'
import { TransportTestInMemoryQueue } from './test/transport-test-in-memory-queue'
import { transportTests } from './transport-tests'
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
  it('should be able to park messages, which the suite below only tests if so', () => {
    expect(new InMemoryPersistence()).toMatchObject({
      recordRefusedOutgoingMessages: expect.any(Function),
      listParkedOutgoingMessages: expect.any(Function),
      replayParkedOutgoingMessages: expect.any(Function),
      removeParkedOutgoingMessages: expect.any(Function)
    })
  })

  workflowStateRoundTripTests(new InMemoryPersistence())
  scheduledMessageRoundTripTests(new InMemoryPersistence())
  outboxTests(new InMemoryPersistence())
  inboxTests(new InMemoryPersistence())
})
