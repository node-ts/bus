/// <reference types="jest" />
// #region suite
import {
  inboxTests,
  outboxTests,
  scheduledMessageRoundTripTests,
  workflowKeyTests,
  workflowStateRoundTripTests
} from '@node-ts/bus-test'
import { documentStore } from './document-store.js'
import { MyPersistence } from './my-persistence.js'

jest.setTimeout(30_000)

describe('MyPersistence', () => {
  // Each suite disposes its persistence when it's done, so give each its own
  workflowStateRoundTripTests(new MyPersistence(documentStore))
  // Only if MyPersistence implements insertWorkflowState(), for workflows that are started by a key. It also has to
  // implement beginTransaction(), which the example doesn't, as the suite runs with withOutbox() too.
  workflowKeyTests(() => new MyPersistence(documentStore))
  // Only if MyPersistence stores outgoing messages, ideally on a database of its own
  scheduledMessageRoundTripTests(new MyPersistence(documentStore))
  // Only if MyPersistence implements beginTransaction(), for withOutbox()
  outboxTests(new MyPersistence(documentStore))
  inboxTests(new MyPersistence(documentStore))
})
// #endregion suite
