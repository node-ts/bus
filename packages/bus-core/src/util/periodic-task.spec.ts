import { IMock, It, Mock, Times } from 'typemoq'
import { Logger } from '../logger'
import { PeriodicTask, PeriodicTaskRunner } from './periodic-task'

describe('PeriodicTaskRunner', () => {
  let logger: IMock<Logger>

  const createSut = (task: Omit<PeriodicTask, 'name'>): PeriodicTaskRunner => {
    logger = Mock.ofType<Logger>()
    return new PeriodicTaskRunner({ name: 'test task', ...task }, logger.object)
  }

  beforeAll(() => {
    // Fake timers and a fixed jitter, so what's asserted doesn't depend on how fast the machine is
    jest.useFakeTimers()
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
  })

  afterAll(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  describe('when it is started', () => {
    const intervalMs = 100
    const jitterMs = 50
    let runsBeforeJitterPassed: number
    let runsAfterJitterPassed: number
    let runsBeforeIntervalPassed: number
    let runsAfterIntervalPassed: number

    beforeAll(async () => {
      let runs = 0
      const sut = createSut({
        intervalMs,
        jitterMs,
        run: async () => {
          runs++
        }
      })
      sut.start()
      await jest.advanceTimersByTimeAsync(jitterMs / 2 - 1)
      runsBeforeJitterPassed = runs
      await jest.advanceTimersByTimeAsync(1)
      runsAfterJitterPassed = runs
      await jest.advanceTimersByTimeAsync(intervalMs - 1)
      runsBeforeIntervalPassed = runs
      await jest.advanceTimersByTimeAsync(1 + jitterMs / 2)
      runsAfterIntervalPassed = runs
      await sut.stop()
    })

    it('should run the task within its jitter of starting', () => {
      expect(runsBeforeJitterPassed).toEqual(0)
      expect(runsAfterJitterPassed).toEqual(1)
    })

    it('should run it again once its interval has passed', () => {
      expect(runsBeforeIntervalPassed).toEqual(1)
      expect(runsAfterIntervalPassed).toEqual(2)
    })
  })

  describe('when it is stopped while the task runs', () => {
    let taskSignal: AbortSignal | undefined
    let wasAborted: boolean | undefined
    let timersOnceStopped: number

    beforeAll(async () => {
      const sut = createSut({
        intervalMs: 60_000,
        jitterMs: 0,
        // Runs until it's stopped, like a cleanup with a large backlog that stops between batches
        run: async signal => {
          taskSignal = signal
          await new Promise(resolve =>
            signal.addEventListener('abort', resolve)
          )
        }
      })
      sut.start()
      await jest.advanceTimersByTimeAsync(0)
      wasAborted = taskSignal?.aborted
      await sut.stop()
      timersOnceStopped = jest.getTimerCount()
    })

    it('should abort it, and stop once it finishes', () => {
      expect(wasAborted).toEqual(false)
      expect(taskSignal?.aborted).toEqual(true)
    })

    it('should not run it again', () => {
      expect(timersOnceStopped).toEqual(0)
    })
  })

  describe('when the task fails', () => {
    let runs: number

    beforeAll(async () => {
      runs = 0
      const sut = createSut({
        intervalMs: 20,
        jitterMs: 0,
        run: async () => {
          runs++
          throw new Error('Task failed')
        }
      })
      sut.start()
      await jest.advanceTimersByTimeAsync(20)
      await sut.stop()
    })

    it('should log a warning each time', () => {
      logger.verify(
        l =>
          l.warn(
            It.is<string>(message => message.includes('test task')),
            It.isAny()
          ),
        Times.exactly(2)
      )
    })

    it('should run it again', () => {
      expect(runs).toEqual(2)
    })
  })
})
