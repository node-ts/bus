import { WorkerPace } from './worker-pace'

describe('WorkerPace', () => {
  let now: number
  let sut: WorkerPace

  /**
   * Has a worker handle messages one after the other, with a wait between them
   */
  const handle = (count: number, durationMs: number, waitMs = 0) => {
    for (let i = 0; i < count; i++) {
      sut.given()
      now += durationMs
      sut.asked()
      now += waitMs
    }
  }

  beforeEach(() => {
    now = 1_000
    sut = new WorkerPace(() => now)
  })

  it('should know nothing before the first message is handled', () => {
    expect(sut.countIn(2_000, 10)).toEqual(0)
    sut.given()
    now += 5
    expect(sut.countIn(2_000, 10)).toEqual(0)
  })

  it('should tell how many messages the workers get through, wherever they wait', () => {
    handle(100, 5, 300)
    expect(sut.countIn(2_000, 1)).toBeCloseTo(400, -1)
    expect(sut.countIn(2_000, 10)).toBeCloseTo(4_000, -2)
  })

  it('should follow handlers that become slower', () => {
    handle(400, 5)
    handle(10, 2_000)
    expect(sut.countIn(2_000, 1)).toBeLessThan(2)
  })

  it('should notice a handler that hangs', () => {
    handle(400, 5)
    sut.given()
    now += 30_000
    expect(sut.countIn(2_000, 1)).toBeLessThan(1)
  })

  it('should keep what it knows while nothing is handled', () => {
    handle(100, 5)
    now += 86_400_000
    expect(sut.countIn(2_000, 1)).toBeCloseTo(400, -1)
  })
})
