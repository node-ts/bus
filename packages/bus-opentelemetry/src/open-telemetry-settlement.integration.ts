import {
  Bus,
  BusConfiguration,
  BusInstance,
  deadLetter,
  defineSchedule,
  handlerFor,
  InMemoryMessage,
  InMemoryQueue,
  Logger,
  retry,
  TransportMessage
} from '@node-ts/bus-core'
import { SpanStatusCode } from '@opentelemetry/api'
import { ReadableSpan } from '@opentelemetry/sdk-trace-base'
import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { openTelemetry } from './open-telemetry'
import { messageTypes, TestTelemetry, TracedCommand, TracedEvent } from './test'
import { useContextManager } from './test/test-telemetry'

const SLOW_DELETE_MS = 150
const SHUTDOWN_TIMEOUT_MS = 200

const everyMinute = defineSchedule('traced', {
  every: 60_000,
  publish: () => new TracedEvent('scheduled')
})

/**
 * An in-memory queue that takes a while to delete a message, as a broker that's far away does
 */
class SlowQueue extends InMemoryQueue {
  async deleteMessage(
    message: TransportMessage<InMemoryMessage>
  ): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, SLOW_DELETE_MS))
    await super.deleteMessage(message)
  }
}

describe('openTelemetry', () => {
  let disableContextManager: () => void
  let telemetry: TestTelemetry
  let settled: EventEmitter
  let bus: BusInstance

  beforeAll(() => {
    disableContextManager = useContextManager()
  })
  afterAll(() => disableContextManager())

  beforeEach(() => {
    telemetry = new TestTelemetry()
    settled = new EventEmitter()
  })

  afterEach(async () => {
    await bus.dispose()
    await telemetry.shutdown()
  })

  const buildBus = (
    configure: (configuration: BusConfiguration) => BusConfiguration
  ): BusInstance =>
    configure(
      Bus.configure()
        .withMessageTypes(messageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withMiddleware(
          {
            incoming: async (context, next) => {
              try {
                await next()
              } finally {
                // Called after openTelemetry()'s own, which ends the process span
                context.onSettled!(({ outcome }) => settled.emit(outcome))
              }
            }
          },
          openTelemetry(telemetry.options()),
          {
            // As a message from outside the bus, which carries no trace context
            outgoing: async (context, next) => {
              context.attributes = { ...context.attributes, attributes: {} }
              await next()
            }
          }
        )
    ).build()

  describe('when a message is retried and then dead-lettered', () => {
    let spans: ReadableSpan[]

    beforeEach(async () => {
      bus = buildBus(configuration =>
        configuration
          .withRecoverability(({ failedAttempts }) =>
            failedAttempts === 1 ? retry(5) : deadLetter()
          )
          .withHandler(
            handlerFor(TracedCommand, async (_command, _attributes, ctx) => {
              ctx.addTelemetryFields?.({ customerId: 'c-1', coupon: null })
              throw new Error('No rooms left')
            })
          )
      )
      await bus.initialize()
      await bus.start()
      const deadLettered = once(settled, 'dead-lettered')
      await bus.send(new TracedCommand('settled'))
      await deadLettered
      spans = telemetry
        .spans()
        .filter(({ name }) => name === `process ${TracedCommand.NAME}`)
    })

    it('should say so on the process span of each attempt', () => {
      expect(
        spans.map(({ attributes }) => [
          attributes['node_ts_bus.message.outcome'],
          attributes['node_ts_bus.message.retry_delay_ms']
        ])
      ).toEqual([
        ['retried', 5],
        ['dead-lettered', undefined]
      ])
    })

    it('should add the fields of the handler, other than null', () => {
      expect(spans[0].attributes['node_ts_bus.fields.customerId']).toEqual(
        'c-1'
      )
      expect(spans[0].attributes).not.toHaveProperty([
        'node_ts_bus.fields.coupon'
      ])
    })

    it('should still mark it as failed', () => {
      expect(spans[0].status.code).toEqual(SpanStatusCode.ERROR)
      expect(spans[0].attributes['error.type']).toEqual('Error')
    })
  })

  describe('when a message takes long to settle', () => {
    it('should end the process span when its handling did', async () => {
      bus = buildBus(configuration =>
        configuration
          .withTransport(new SlowQueue())
          .withHandler(handlerFor(TracedCommand, async () => undefined))
      )
      await bus.initialize()
      await bus.start()
      const handled = once(settled, 'handled')
      await bus.send(new TracedCommand('slow'))
      await handled
      const [seconds, nanoseconds] = telemetry.span(
        `process ${TracedCommand.NAME}`
      ).duration
      expect(seconds * 1_000 + nanoseconds / 1e6).toBeLessThan(SLOW_DELETE_MS)
    })
  })

  describe('when dispose() stops waiting for a message', () => {
    it('should end its process span then, though its handler has not', async () => {
      const handling = Promise.withResolvers<void>()
      bus = buildBus(configuration =>
        configuration.withShutdownTimeout(SHUTDOWN_TIMEOUT_MS).withHandler(
          handlerFor(TracedCommand, async (_command, _attributes, ctx) => {
            ctx.addTelemetryFields?.({ customerId: 'c-1' })
            settled.emit('received')
            await handling.promise
          })
        )
      )
      await bus.initialize()
      await bus.start()
      const received = once(settled, 'received')
      await bus.send(new TracedCommand('hung'))
      await received
      await bus.dispose()
      const spans = telemetry
        .spans()
        .filter(({ name }) => name === `process ${TracedCommand.NAME}`)
      // Before the assertions, so that nothing hangs if they fail
      handling.resolve()
      expect(spans.map(({ attributes }) => attributes)).toMatchObject([
        {
          'node_ts_bus.message.outcome': 'abandoned',
          'node_ts_bus.fields.customerId': 'c-1'
        }
      ])
    })
  })

  describe('when start() is called with an active span', () => {
    it('should give received and scheduled messages traces of their own', async () => {
      bus = buildBus(configuration =>
        configuration
          .withHandler(
            handlerFor(TracedCommand, async () => {
              settled.emit('received')
            })
          )
          .withHandler(
            handlerFor(TracedEvent, async () => {
              settled.emit('scheduled')
            })
          )
          .withSchedule(
            // Due far more often than defineSchedule() allows
            { ...everyMinute, every: 1_000 }
          )
      )
      const isDone = Promise.all([
        once(settled, 'received'),
        once(settled, 'scheduled')
      ])
      const tracer = telemetry.tracerProvider.getTracer('startup')
      const startupTraceId = await tracer.startActiveSpan(
        'startup',
        async span => {
          await bus.initialize()
          await bus.start()
          span.end()
          return span.spanContext().traceId
        }
      )
      await bus.send(new TracedCommand('received'))
      await isDone
      await bus.stop()
      const spans = telemetry
        .spans()
        .filter(({ name }) => /^(process|publish)/.test(name))
      expect(spans.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          `process ${TracedCommand.NAME}`,
          `publish ${TracedEvent.NAME}`,
          `process ${TracedEvent.NAME}`
        ])
      )
      spans.forEach(span => {
        expect(span.spanContext().traceId).not.toEqual(startupTraceId)
        expect(span.parentSpanContext).toBeUndefined()
      })
    })
  })
})
