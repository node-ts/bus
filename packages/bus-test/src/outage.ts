import { BusHealth, BusInstance } from '@node-ts/bus-core'
import { UnreliableServer } from './unreliable-server'

/**
 * How often to ask for the health of a bus, which is far more often than a probe does
 */
const PROBE_INTERVAL_MS = 50

/**
 * Asks for the health of a bus until it's as expected
 * @param isExpected whether it is
 * @param onProbe called with every one, the last too
 */
export const healthOnce = async (
  bus: BusInstance,
  isExpected: (health: BusHealth) => boolean,
  onProbe: (health: BusHealth) => void = () => undefined
): Promise<BusHealth> => {
  while (true) {
    const health = bus.health()
    onProbe(health)
    if (isExpected(health)) {
      return health
    }
    await new Promise(resolve => setTimeout(resolve, PROBE_INTERVAL_MS))
  }
}

/**
 * Has the server go away or stop answering, and then come back, and checks what a healthy bus reports from its start to its
 * end
 * @param mode what happens to the server
 * @param part what of the bus is connected to it
 * @param confidential what the health may not show
 */
export const expectOutageReported = async (
  bus: BusInstance,
  server: UnreliableServer,
  mode: 'down' | 'frozen',
  part: 'transport' | 'persistence',
  confidential: string[]
): Promise<void> => {
  const probes: BusHealth[] = []
  const onProbe = (health: BusHealth) => probes.push(health)
  const startedAt = Date.now()

  server.mode = mode
  if (mode === 'down') {
    server.drop()
  }
  const outage = await healthOnce(
    bus,
    ({ status }) => status === 'unhealthy',
    onProbe
  )
  const unhealthyAfterMs = Date.now() - startedAt

  // What a frozen server was sent is lost, so its connections can't be used again
  server.mode = 'up'
  server.drop()
  await healthOnce(bus, ({ status }) => status === 'healthy', onProbe)

  expect(outage[part]).toMatchObject({
    status: 'down',
    since: expect.any(Date),
    reason: expect.any(String)
  })
  // A connection that's only just lost isn't an outage yet
  expect(unhealthyAfterMs).toBeGreaterThan(4_500)
  expect(probes.every(({ live, ready }) => live && ready)).toEqual(true)
  const shown = JSON.stringify(probes)
  expect(confidential.filter(text => shown.includes(text))).toEqual([])
}
