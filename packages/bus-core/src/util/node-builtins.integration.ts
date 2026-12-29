import crypto from 'node:crypto'
import timers, { setImmediate } from 'node:timers/promises'
import { Mock } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { Bus, BusInstance } from '../service-bus'
import { TestCommand } from '../test'
import { InMemoryQueue } from '../transport'

/**
 * An in-memory queue that doesn't wait for a message, so the bus waits before it reads again
 */
class ImpatientQueue extends InMemoryQueue {
  async readNextMessage() {
    return this.depth ? super.readNextMessage() : undefined
  }
}

describe('Node.js built-ins', () => {
  describe('when a test replaces functions of node:crypto and node:timers/promises', () => {
    const id = '00000000-0000-4000-8000-000000000000'
    const messageIds: (string | undefined)[] = []
    let numWaits = 0
    let bus: BusInstance

    beforeAll(async () => {
      jest.spyOn(crypto, 'randomUUID').mockReturnValue(id)
      jest.spyOn(timers, 'setTimeout').mockImplementation(async () => {
        numWaits++
        await setImmediate()
        return undefined as never
      })
      const queue = new ImpatientQueue()
      bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(queue)
        .withHandler(
          handlerFor(TestCommand, (_message, { messageId }) => {
            messageIds.push(messageId)
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await queue.idle()
    })

    afterAll(async () => {
      await bus.dispose()
      jest.restoreAllMocks()
    })

    it('should use the ids it returns', () => {
      expect(messageIds).toEqual([id])
    })

    it('should wait with it between reads of an empty queue', () => {
      expect(numWaits).toBeGreaterThan(0)
    })
  })
})
