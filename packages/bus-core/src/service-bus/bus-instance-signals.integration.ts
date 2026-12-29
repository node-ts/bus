import { join } from 'node:path'
import { ServiceProcess } from '../test'
import { sleep } from '../util'

const script = join(__dirname, '../test/signalled-service.mts')

/**
 * Longer than the bus takes signals for repeats of the first
 */
const AFTER_REPEATS_MS = 1_200

describe('BusInstance signals', () => {
  jest.setTimeout(30_000)

  let sut: ServiceProcess
  let end: number | NodeJS.Signals

  /**
   * Runs a scenario, and once it has printed a line, sends it a signal and then the rest, each after its delay
   */
  const signalWhen = async (
    scenario: string,
    line: string,
    signal: NodeJS.Signals,
    ...then: [delayMs: number, signal: NodeJS.Signals][]
  ) => {
    sut = new ServiceProcess(script, scenario)
    await sut.printed(line)
    sut.signal(signal)
    for (const [delayMs, next] of then) {
      await sleep(delayMs)
      sut.signal(next)
    }
    end = await sut.end()
  }

  describe('when only the bus listens for a signal', () => {
    describe.each(['SIGINT', 'SIGTERM'] as const)('and gets %s', signal => {
      beforeAll(async () => signalWhen('handling', 'handling', signal))

      it('should finish the message being handled, close its connections and let the process end', () => {
        expect(sut.output).toEqual(['handling', 'handled', 'bus disposed'])
        expect(end).toEqual(0)
      })
    })

    describe('and gets one given to withInterruptSignals()', () => {
      beforeAll(async () => signalWhen('another signal', 'handling', 'SIGUSR2'))

      it('should finish the message being handled and let the process end', () => {
        expect(sut.output).toEqual(['handling', 'handled', 'bus disposed'])
        expect(end).toEqual(0)
      })
    })

    describe('and one Ctrl+C arrives several times', () => {
      beforeAll(async () =>
        signalWhen(
          'handling',
          'handling',
          'SIGINT',
          [1, 'SIGINT'],
          [40, 'SIGINT'],
          [200, 'SIGTERM']
        )
      )

      it('should finish the message being handled', () => {
        expect(sut.output).toEqual(['handling', 'handled', 'bus disposed'])
        expect(end).toEqual(0)
      })
    })

    describe('and one Ctrl+C arrives again once the bus is disposed', () => {
      beforeAll(async () => {
        sut = new ServiceProcess(script, 'disposed by a signal')
        await sut.printed('ready')
        sut.signal('SIGINT')
        await sut.printed('finished')
        sut.signal('SIGINT')
        // Nothing keeps the process running after this
        sut.signal('SIGUSR2')
        end = await sut.end()
      })

      it('should let the process end by itself', () => {
        expect(sut.output).toEqual(['ready', 'bus disposed', 'finished'])
        expect(end).toEqual(0)
      })
    })

    describe.each(['SIGINT', 'SIGTERM'] as const)(
      'and %s follows while a handler never finishes',
      second => {
        beforeAll(async () =>
          signalWhen('handling forever', 'handling', 'SIGINT', [
            AFTER_REPEATS_MS,
            second
          ])
        )

        it('should end the process at once', () => {
          expect(sut.output).toEqual(['handling'])
          expect(end).toEqual(second)
        })
      }
    )
  })

  describe('when the application listens for the signal too', () => {
    describe.each([
      'on before the bus',
      'on after the bus',
      'once before the bus',
      'once after the bus'
    ])('with %s', listener => {
      beforeAll(async () =>
        signalWhen(`application listens with ${listener}`, 'ready', 'SIGTERM')
      )

      it('should only stop, so the application can send until it disposes the bus', () => {
        expect(sut.output).toEqual([
          'ready',
          'bus stopped',
          'sent',
          'bus disposed'
        ])
        expect(end).toEqual(0)
      })
    })

    describe('and stops the bus itself', () => {
      beforeAll(async () =>
        signalWhen('application stops the bus itself', 'handling', 'SIGTERM')
      )

      it('should leave that to the application', () => {
        expect(sut.output).toEqual([
          'handling',
          'handled',
          'stopped',
          'bus disposed'
        ])
        expect(end).toEqual(0)
      })
    })

    describe('and stops the bus once it has stopped by itself', () => {
      beforeAll(async () =>
        signalWhen(
          'application stops the bus after it has stopped',
          'ready',
          'SIGTERM'
        )
      )

      it('should have nothing left to do, and not reject', () => {
        expect(sut.output).toEqual(['ready', 'bus stopped', 'bus disposed'])
        expect(end).toEqual(0)
      })
    })

    describe('and only sends', () => {
      beforeAll(async () =>
        signalWhen('send-only with a listener', 'ready', 'SIGTERM')
      )

      it('should leave shutting down to the application', () => {
        expect(sut.output).toEqual(['ready', 'sent', 'sender disposed'])
        expect(end).toEqual(0)
      })
    })

    describe('and one Ctrl+C arrives twice, but the application only listens once', () => {
      beforeAll(async () =>
        signalWhen(
          'application disposes the bus with once',
          'handling',
          'SIGINT',
          [20, 'SIGINT']
        )
      )

      it('should finish the message being handled', () => {
        expect(sut.output).toEqual(['handling', 'handled', 'bus disposed'])
        expect(end).toEqual(0)
      })
    })

    describe('and never disposes the bus', () => {
      beforeAll(async () => {
        sut = new ServiceProcess(script, 'application never disposes the bus')
        await sut.printed('ready')
        sut.signal('SIGTERM')
        await sut.printed(/^warning/)
        sut.signal('SIGTERM')
        end = await sut.end()
      })

      it('should warn once, with the signal and what to do', () => {
        expect(sut.output).toEqual([
          'ready',
          'heard',
          expect.stringMatching(/SIGTERM.*bus\.dispose\(\)/)
        ])
      })

      it('should end the process at the second signal', () => {
        expect(end).toEqual('SIGTERM')
      })
    })

    describe('and never disposes a bus that has no connections', () => {
      beforeAll(async () =>
        signalWhen(
          'application never disposes a bus that has no connections',
          'ready',
          'SIGTERM'
        )
      )

      it('should let the process end without waiting to warn', () => {
        expect(sut.output).toEqual(['ready', 'heard'])
        expect(end).toEqual(0)
      })
    })

    describe('and starts the bus again', () => {
      beforeAll(async () => {
        sut = new ServiceProcess(script, 'application starts the bus again')
        await sut.printed('ready')
        sut.signal('SIGTERM')
        await sut.printed('handling')
        sut.signal('SIGTERM')
        end = await sut.end()
      })

      it('should listen for the next signal', () => {
        expect(sut.output).toEqual([
          'ready',
          'started again',
          'handling',
          'handled',
          'bus disposed'
        ])
        expect(end).toEqual(0)
      })
    })
  })

  describe('when a signal arrives', () => {
    it.each<[state: string, line: string, output: string[]]>([
      [
        'starting',
        'bus starting',
        ['bus starting', 'start() resolved', 'bus disposed']
      ],
      [
        'initialized only',
        'ready',
        ['ready', 'bus disposed', 'start() resolved']
      ],
      [
        'stopping',
        'stopping',
        ['handling', 'stopping', 'handled', 'bus disposed']
      ],
      ['stopped', 'ready', ['ready', 'bus disposed']],
      [
        'disposing',
        'disposing',
        ['handling', 'disposing', 'handled', 'bus disposed']
      ]
    ])(
      'should close the connections of a bus that is %s',
      async (state, line, output) => {
        await signalWhen(state, line, 'SIGTERM')
        expect(sut.output).toEqual(output)
        expect(end).toEqual(0)
      }
    )

    describe('and the bus is started before Node.js has passed it on', () => {
      beforeAll(async () => {
        sut = new ServiceProcess(script, 'signalled as it starts')
        end = await sut.end()
      })

      it('should close its connections and let the process end', () => {
        expect(sut.output).toEqual(['start() resolved', 'bus disposed'])
        expect(end).toEqual(0)
      })
    })

    it.each([
      ['connecting', 'bus connecting'],
      ['disposed', 'ready'],
      ['send-only', 'ready'],
      ['no signals', 'handling']
    ])(
      'should leave ending the process to Node.js: %s',
      async (state, line) => {
        await signalWhen(state, line, 'SIGTERM')
        expect(end).toEqual('SIGTERM')
      }
    )
  })

  describe('when a signal does not end the process, as in a container', () => {
    describe('and the buses are connecting', () => {
      beforeAll(async () =>
        signalWhen('connecting as process 1', 'two connecting', 'SIGTERM')
      )

      it('should dispose them once they have connected, without starting them', () => {
        expect(sut.output).toEqual(
          expect.arrayContaining([
            'one disposed',
            'two disposed',
            'start() resolved'
          ])
        )
        expect(end).toEqual(0)
      })
    })

    describe('and the bus only sends', () => {
      beforeAll(async () => {
        sut = new ServiceProcess(script, 'send-only as process 1')
        await sut.printed('ready')
        sut.signal('SIGTERM')
        sut.signal('SIGUSR2')
        end = await sut.end()
      })

      it('should still send', () => {
        expect(sut.output).toEqual(['ready', 'sent', 'sender disposed'])
        expect(end).toEqual(0)
      })
    })
  })

  describe('when a process has several buses', () => {
    describe('and they come from two copies of bus-core', () => {
      beforeAll(async () =>
        signalWhen('two copies of bus-core', 'ready', 'SIGTERM')
      )

      it('should dispose them all', () => {
        expect(sut.output).toEqual([
          'ready',
          expect.stringMatching(/^(one|two) disposed$/),
          expect.stringMatching(/^(one|two) disposed$/)
        ])
        expect(end).toEqual(0)
      })
    })

    describe('and one is handling a message', () => {
      beforeAll(async () => signalWhen('several buses', 'handling', 'SIGTERM'))

      it('should dispose them all, and the persistence they share last', () => {
        expect(sut.output).toEqual([
          'handling',
          expect.stringMatching(/^(sender|idle) disposed$/),
          expect.stringMatching(/^(sender|idle) disposed$/),
          'handled',
          'busy disposed',
          'persistence disposed'
        ])
        expect(end).toEqual(0)
      })
    })

    describe('and one is still connecting', () => {
      beforeAll(async () =>
        signalWhen('another bus connecting', 'late connecting', 'SIGTERM')
      )

      it('should dispose it once it has connected, without ending the message another is handling', () => {
        expect(sut.output).toEqual(
          expect.arrayContaining([
            'start() resolved',
            'late disposed',
            'handled',
            'busy disposed'
          ])
        )
        expect(end).toEqual(0)
      })
    })
  })
})
