'use strict'
// What TypeScript compiles `export default Bus.configure()…` to with `"module": "commonjs"`
/* eslint-disable @typescript-eslint/no-require-imports -- the compiler writes them */
Object.defineProperty(exports, '__esModule', { value: true })
const bus_core_1 = require('@node-ts/bus-core')
const bus_messages_1 = require('@node-ts/bus-messages')

class PrunedQueue extends bus_core_1.InMemoryQueue {
  async provision() {
    return { adapter: 'PrunedQueue', resources: [] }
  }

  async prune() {
    return {
      adapter: 'PrunedQueue',
      resources: [],
      removed: [],
      failed: [],
      notFound: []
    }
  }
}

exports.default = bus_core_1.Bus.configure()
  .withTransport(new PrunedQueue())
  .withPersistence(new bus_core_1.InMemoryPersistence())
  .withHandler(
    bus_core_1.handlerFor(
      bus_messages_1.defineEvent('fixture/order-placed')(),
      () => undefined
    )
  )
