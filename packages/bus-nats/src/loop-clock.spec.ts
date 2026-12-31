import { sleep } from '@node-ts/bus-core'
import { LoopClock } from './loop-clock'

const INTERVAL_MS = 10
const BUSY_MS = 200

describe('LoopClock', () => {
  const sut = new LoopClock()
  let busyFrom: number
  let whileIdle: number
  let afterBusy: number

  beforeAll(async () => {
    sut.start(INTERVAL_MS)
    await sleep(10 * INTERVAL_MS)
    whileIdle = performance.now() - sut.earliestArrival
    busyFrom = performance.now()
    while (performance.now() - busyFrom < BUSY_MS);
    // Timers run before what has arrived is read, which is before this
    await new Promise(setImmediate)
    afterBusy = sut.earliestArrival
    sut.stop()
  })

  it('should be close to now while the process is idle', () => {
    expect(whileIdle).toBeLessThan(BUSY_MS)
  })

  it('should be before the process was busy, for what is read right after', () => {
    expect(afterBusy).toBeLessThanOrEqual(busyFrom)
  })
})
