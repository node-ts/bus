// The service that check-bundles.mjs bundles and runs. It fails unless the message it sends is handled.
import { Bus, HandlerNotRecognized, handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import assert from 'node:assert/strict'

const Ping = defineCommand('@node-ts/bundled-bus/ping')()

const run = async () => {
  assert.throws(
    () => Bus.configure().withHandler(undefined),
    error => error instanceof HandlerNotRecognized
  )

  const handled = Promise.withResolvers()
  const bus = Bus.configure()
    .withHandler(handlerFor(Ping, command => handled.resolve(command)))
    .build()
  await bus.initialize()
  await bus.start()
  await bus.send(Ping())
  assert.equal((await handled.promise).$name, Ping.NAME)
  await bus.dispose()
}

// Not a top-level await, which a CommonJS bundle can't have
run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
