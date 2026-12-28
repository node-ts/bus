import { Bus } from '@node-ts/bus-core'

const main = async () => {
  const bus = Bus.configure().build()

  // Check that the queues and subscriptions the bus needs exist, then start handling messages
  await bus.initialize()
  await bus.start()
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
