import { OutgoingMessage } from '@node-ts/bus-core'
import { randomUUID } from 'node:crypto'
import { TestCommand } from './helpers'

/**
 * Far enough ahead that a running bus never finds the suite's stored messages due, since it claims them at the
 * current time. The store tests claim at explicit times from here.
 */
const STORE_TEST_EPOCH = Date.parse('2900-01-01T00:00:00.000Z')

export const LEASE_MS = 10_000

export const MAX_LEASE_MS = 3 * LEASE_MS

/**
 * A time after the store tests' epoch
 */
export const at = (offsetMs: number): Date =>
  new Date(STORE_TEST_EPOCH + offsetMs)

export const createOutgoingMessage = (
  dueAt: Date,
  kind: OutgoingMessage['kind'] = 'send'
): OutgoingMessage => {
  const id = randomUUID()
  return {
    id,
    kind,
    message: {
      $name: TestCommand.NAME,
      $version: 1,
      value: 'scheduled',
      date: '2020-01-02T03:04:05.006Z',
      nested: { 'dotted.key': 1, $dollarKey: [{ '%percent': true }] }
    },
    attributes: {
      correlationId: randomUUID(),
      messageId: id,
      sentAt: '2026-01-01T00:00:00.000Z',
      attributes: { tenant: 'a', count: 2, flag: true },
      stickyAttributes: { workflowId: randomUUID() }
    },
    headers: { 'x-tenant': 'a', 'x-count': 3, 'x-flag': false },
    dueAt
  }
}

export const createReply = (dueAt: Date): OutgoingMessage => ({
  ...createOutgoingMessage(dueAt, 'reply'),
  destination: 'requester-queue'
})
