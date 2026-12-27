import { EndpointNotFound, Logger } from '@node-ts/bus-core'
import { ConfirmChannel, IllegalOperationError, Options } from 'amqplib'
import { EventEmitter } from 'node:events'
import { IMock, It, Mock, Times } from 'typemoq'
import {
  RabbitMqMessageNotConfirmed,
  RabbitMqNotConfirmedReason,
  RabbitMqTopologyRefused
} from './error'
import { MAX_SENT_HEADERS } from './headers-size'
import {
  OutgoingRabbitMqMessage,
  RabbitMqPublisher,
  TopologyRefusal
} from './rabbitmq-publisher'

interface Written {
  value: string
  confirm: (error?: Error | null) => void
}

/**
 * A confirm channel that records what's written to it, and confirms it when the test says so
 */
class FakeChannel extends EventEmitter {
  readonly written: Written[] = []
  isClosing = false
  isClosed = false

  publish = (
    _exchange: string,
    _routingKey: string,
    content: Buffer,
    options: Options.Publish,
    callback: (error: unknown) => void
  ): boolean => {
    if (this.isClosing || this.isClosed) {
      throw new IllegalOperationError('Channel closed', '')
    }
    if ((options.messageId?.length ?? 0) > 255) {
      throw new TypeError("Field 'messageId' is the wrong type")
    }
    this.written.push({
      value: content.toString(),
      confirm: (error = null) => callback(error)
    })
    return true
  }
  close = async () => {
    this.lose()
  }

  get values(): string[] {
    return this.written.map(({ value }) => value)
  }

  confirm(value: string, error?: Error): void {
    this.written.findLast(w => w.value === value)!.confirm(error)
  }

  confirmAll(): void {
    this.written.forEach(({ confirm }) => confirm())
  }

  return(routingKey: string, messageId: string): void {
    this.emit('return', { fields: { routingKey }, properties: { messageId } })
  }

  /**
   * Closes the channel, with the broker's error if there is one. amqplib then fails everything that was written.
   */
  lose(error?: Error): void {
    if (this.isClosed) {
      return
    }
    this.isClosed = true
    if (error) {
      this.emit('error', error)
    }
    this.emit('close')
    this.written.forEach(({ confirm }) => confirm(new Error('channel closed')))
  }
}

const brokerError = (code: number, message = 'refused') =>
  Object.assign(new Error(message), { code })

/**
 * Lets everything that isn't waiting on a timer finish
 */
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

const HOUR = 3_600_000
const STOP_LIMIT = 5_000
const WAITING = 'The bus is stopping, but'

describe('RabbitMqPublisher', () => {
  let logger: IMock<Logger>
  let sut: RabbitMqPublisher
  let channels: FakeChannel[]
  /**
   * Holds back opening a channel, as while the connection is lost
   */
  let connected: Promise<void>
  let reconnect: () => void
  /**
   * How each send ended, by the value of its message
   */
  let results: Map<string, unknown>
  /**
   * Why messages to the `handled` exchange can't be sent
   */
  let refusal: TopologyRefusal | undefined

  const channel = () => channels.at(-1)!

  const disconnected = () => {
    connected = new Promise(resolve => (reconnect = resolve))
  }

  const message = (
    value: string,
    overrides: Partial<OutgoingRabbitMqMessage> = {}
  ): OutgoingRabbitMqMessage => ({
    messageName: 'test-message',
    exchange: 'test-exchange',
    routingKey: '',
    content: Buffer.from(value),
    ...overrides,
    options: { messageId: value, ...overrides.options }
  })

  const track = (value: string, sent: Promise<void>) => {
    sent.then(
      () => results.set(value, 'resolved'),
      (error: unknown) => results.set(value, error)
    )
  }

  const send = (value: string, overrides?: Partial<OutgoingRabbitMqMessage>) =>
    track(value, sut.publish(message(value, overrides)))

  const sendStored = (value: string, timeoutMs = 10_000) =>
    track(value, sut.publish(message(value), timeoutMs))

  const sendCopy = (value: string, isNeeded = () => true) =>
    track(value, sut.publishCopy(message(value), isNeeded))

  const reply = (value: string, routingKey: string, messageId = value) =>
    send(value, {
      exchange: '',
      routingKey,
      options: { messageId, mandatory: true }
    })

  /**
   * Closes the connection as the broker does with an error, or as a dropped socket does
   */
  const loseConnection = async (error?: Error & { code: number }) => {
    if (error) {
      sut.connectionClosedByBroker(error)
    }
    const lost = channel()
    lost.lose()
    sut.connectionLost()
    await settle()
  }

  const create = (maxUnconfirmed = 256) => {
    logger = Mock.ofType<Logger>()
    channels = []
    results = new Map()
    connected = Promise.resolve()
    refusal = undefined
    sut = new RabbitMqPublisher(
      async () => {
        await connected
        const opened = new FakeChannel()
        channels.push(opened)
        return opened as unknown as ConfirmChannel
      },
      logger.object,
      {
        maxUnconfirmed,
        topologyRefusal: ({ exchange }) =>
          exchange === 'handled' ? refusal : undefined
      }
    )
  }

  /**
   * Opens the first channel, so that sends are written straight away
   */
  const open = async () => {
    send('first')
    await settle()
    channel().confirmAll()
    channel().written.length = 0
    await settle()
    results.clear()
  }

  const verifyWarnings = (text: string, times: Times) =>
    logger.verify(
      l =>
        l.warn(
          It.is<string>(m => m.includes(text)),
          It.isAny()
        ),
      times
    )

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    create()
    await open()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('when the broker answers', () => {
    it('should resolve only once it confirms the message', async () => {
      send('a')
      await settle()
      expect(channel().values).toEqual(['a'])
      expect(results.size).toEqual(0)
      channel().confirm('a')
      await settle()
      expect(results.get('a')).toEqual('resolved')
    })

    it('should reject a nacked message, which other queues may have', async () => {
      send('a')
      channel().confirm('a', new Error('message nacked'))
      await settle()
      expect(results.get('a')).toBeInstanceOf(RabbitMqMessageNotConfirmed)
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Nacked,
        messageName: 'test-message',
        messageId: 'a',
        destination: 'test-exchange',
        mayArrive: true
      })
    })

    it('should not send a nacked message again', async () => {
      send('a')
      channel().confirm('a', new Error('message nacked'))
      await settle()
      expect(channel().values).toEqual(['a'])
    })

    it('should settle every message of a bulk confirm', async () => {
      ;['a', 'b', 'c'].forEach(value => send(value))
      channel().confirmAll()
      await settle()
      expect([...results.values()]).toEqual([
        'resolved',
        'resolved',
        'resolved'
      ])
    })
  })

  describe('when a message cannot be sent', () => {
    it('should reject headers over the limit without writing them', async () => {
      send('a', {
        options: { headers: { attributes: 'x'.repeat(MAX_SENT_HEADERS) } }
      })
      await settle()
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: false
      })
      expect(channel().written).toHaveLength(0)
    })

    it('should reject one amqplib cannot encode, and send the next', async () => {
      send('a', { options: { messageId: 'x'.repeat(256) } })
      send('b')
      await settle()
      expect(results.get('a')).toBeInstanceOf(TypeError)
      expect(channel().values).toEqual(['b'])
    })

    it('should reject content over the maximum the broker names, without writing it again', async () => {
      const large = 'x'.repeat(200)
      send('a')
      send(large)
      channel().lose(
        brokerError(
          406,
          'PRECONDITION_FAILED - message size 200 is larger than configured max size 100'
        )
      )
      await settle()
      expect(channel().values).toEqual(['a'])
      channel().confirm('a')
      await settle()
      expect(results.get('a')).toEqual('resolved')
      expect(results.get(large)).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: false
      })

      const another = 'y'.repeat(101)
      send(another)
      await settle()
      expect(results.get(another)).toBeInstanceOf(RabbitMqMessageNotConfirmed)
      expect(channel().values).toEqual(['a'])
    })

    it('should leave messages waiting while the channel is closing', async () => {
      channel().isClosing = true
      send('a')
      await settle()
      expect(results.size).toEqual(0)
      channel().lose()
      await settle()
      expect(channel().values).toEqual(['a'])
    })

    it('should reject what is waiting once the connection cannot be recovered', async () => {
      const failure = new Error('Gave up')
      send('a')
      connected = Promise.reject(failure)
      connected.catch(() => undefined)
      await loseConnection()
      expect(results.get('a')).toBe(failure)
    })
  })

  describe('when the connection is lost', () => {
    it('should send what was not confirmed again, first and in order', async () => {
      ;['a', 'b', 'c'].forEach(value => send(value))
      channel().confirm('b')
      disconnected()
      await loseConnection()
      send('d')
      reconnect()
      await settle()
      expect(channel().values).toEqual(['a', 'c', 'd'])
    })

    it('should ignore the errors amqplib fails unconfirmed messages with', async () => {
      send('a')
      await loseConnection()
      channel().confirm('a')
      await settle()
      expect(results.get('a')).toEqual('resolved')
    })

    it('should keep an ordinary send waiting for as long as it takes, then write it', async () => {
      disconnected()
      await loseConnection()
      send('a')
      await jest.advanceTimersByTimeAsync(HOUR)
      expect(results.size).toEqual(0)
      reconnect()
      await settle()
      expect(channel().values).toEqual(['a'])
    })

    it('should reject a stored message when its time is up, and never write it', async () => {
      disconnected()
      await loseConnection()
      sendStored('a')
      await jest.advanceTimersByTimeAsync(10_000)
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.TimedOut,
        mayArrive: false
      })
      reconnect()
      send('b')
      await settle()
      expect(channel().values).toEqual(['b'])
    })

    it('should say that a stored message which was written may arrive', async () => {
      sendStored('a')
      await jest.advanceTimersByTimeAsync(10_000)
      expect(results.get('a')).toMatchObject({ mayArrive: true })
    })
  })

  describe('when the exchange has to be checked', () => {
    it('should write the message once it is', async () => {
      let checked: () => void = () => undefined
      send('a', {
        ensureExchange: async () => new Promise(resolve => (checked = resolve))
      })
      await settle()
      expect(channel().written).toHaveLength(0)
      checked()
      await settle()
      expect(channel().values).toEqual(['a'])
    })

    it('should not write a stored message whose time was up first', async () => {
      let checked: () => void = () => undefined
      track(
        'a',
        sut.publish(
          message('a', {
            ensureExchange: async () =>
              new Promise(resolve => (checked = resolve))
          }),
          100
        )
      )
      await jest.advanceTimersByTimeAsync(100)
      expect(results.get('a')).toMatchObject({ mayArrive: false })
      checked()
      await settle()
      expect(channel().written).toHaveLength(0)
    })

    it('should reject the message if the exchange does not exist', async () => {
      const missing = new Error('missing')
      send('a', { ensureExchange: async () => Promise.reject(missing) })
      await settle()
      expect(results.get('a')).toBe(missing)
    })
  })

  describe('when the broker says an exchange does not exist', () => {
    const missing = new Error('missing')
    let checks: string[]

    beforeEach(async () => {
      checks = []
      const ensureExchange =
        (exchange: string, isMissing: boolean) => (again: boolean) => {
          if (!again) {
            return undefined
          }
          checks.push(exchange)
          return isMissing ? Promise.reject(missing) : Promise.resolve()
        }
      send('bad', {
        exchange: 'deleted',
        ensureExchange: ensureExchange('deleted', true)
      })
      ;['a', 'b'].forEach(value =>
        send(value, { ensureExchange: ensureExchange('test-exchange', false) })
      )
      channel().lose(brokerError(404))
      await settle()
    })

    it('should check each exchange again once', () => {
      expect(checks).toEqual(['deleted', 'test-exchange'])
    })

    it('should only reject the messages of the missing one', () => {
      expect(results.get('bad')).toBe(missing)
      expect(results.size).toEqual(1)
    })

    it('should send the others again together, in order', () => {
      expect(channel().values).toEqual(['a', 'b'])
    })

    it('should send them one at a time after a second 404', async () => {
      channel().lose(brokerError(404))
      await settle()
      expect(channel().values).toEqual(['a'])
      expect(checks).toHaveLength(2)
    })
  })

  describe('when the broker closes the channel with an error', () => {
    beforeEach(async () => {
      ;['a', 'bad', 'c'].forEach(value => send(value))
      channel().lose(brokerError(403))
      await settle()
    })

    it('should send what was unconfirmed one at a time, before anything newer', async () => {
      send('new')
      expect(channel().values).toEqual(['a'])
      channel().confirm('a')
      expect(channel().values).toEqual(['a', 'bad'])
    })

    it('should reject the message that fails alone, and send the rest', async () => {
      send('new')
      send('newer')
      channel().confirm('a')
      channel().lose(brokerError(403))
      await settle()
      expect(results.get('bad')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: false,
        error: { code: 403 }
      })
      channel().confirm('c')
      expect(channel().values).toEqual(['c', 'new', 'newer'])
      expect(channels).toHaveLength(3)
    })
  })

  describe('when the broker closes the connection with an error', () => {
    it('should reject a message after two while it was alone, and not count one it shared', async () => {
      send('a')
      send('bad')
      await loseConnection(brokerError(541))
      channel().confirm('a')
      await loseConnection(brokerError(541))
      expect(results.has('bad')).toEqual(false)
      expect(channel().values).toEqual(['bad'])
      await loseConnection(brokerError(541))
      expect(results.get('bad')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: true,
        error: { code: 541 }
      })
    })

    it('should not reject one that is confirmed in between', async () => {
      send('a')
      await loseConnection(brokerError(541))
      channel().confirm('a')
      await settle()
      expect(results.get('a')).toEqual('resolved')
    })

    it('should not hold an error from an earlier connection against a message', async () => {
      await loseConnection(brokerError(541))
      send('a')
      send('b')
      await settle()
      await loseConnection()
      expect(channel().values).toEqual(['a', 'b'])
    })

    it('should not blame a message while one that timed out is still unanswered', async () => {
      sendStored('slow', 100)
      await jest.advanceTimersByTimeAsync(100)
      send('a')
      await loseConnection(brokerError(541))
      await loseConnection(brokerError(541))
      expect(results.has('a')).toEqual(false)
      await loseConnection(brokerError(541))
      expect(results.get('a')).toBeInstanceOf(RabbitMqMessageNotConfirmed)
    })
  })

  describe('when the connection is lost without an error', () => {
    it('should send a message alone from its third time', async () => {
      send('a')
      send('b')
      await loseConnection()
      expect(channel().values).toEqual(['a', 'b'])
      await loseConnection()
      expect(channel().values).toEqual(['a', 'b'])
      await loseConnection()
      expect(channel().values).toEqual(['a'])
    })

    it('should reject one that was alone the fifth time, not before', async () => {
      send('a')
      for (let losses = 0; losses < 4; losses++) {
        await loseConnection()
      }
      expect(results.size).toEqual(0)
      await loseConnection()
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: true
      })
    })

    it('should not take the code of a socket error for one of the broker', async () => {
      send('a')
      send('b')
      channel().lose(
        Object.assign(new Error('reset'), { code: 'ECONNRESET' as never })
      )
      sut.connectionLost()
      await settle()
      expect(channel().values).toEqual(['a', 'b'])
    })
  })

  describe('when a stored message times out as a suspect', () => {
    beforeEach(async () => {
      sendStored('bad', 100)
      await loseConnection(brokerError(541))
      await jest.advanceTimersByTimeAsync(100)
      // It's still unanswered, so this counts against it too
      await loseConnection()
    })

    it('should send it alone from the start of its next attempt', async () => {
      sendStored('bad')
      sendStored('b')
      await settle()
      expect(channels).toHaveLength(3)
      expect(channel().values).toEqual(['bad'])
    })

    it('should add to what it was blamed for', async () => {
      results.clear()
      sendStored('bad')
      await settle()
      await loseConnection(brokerError(541))
      expect(results.get('bad')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused
      })
    })

    it('should forget that once it is confirmed', async () => {
      sendStored('bad')
      await settle()
      channel().confirm('bad')
      sendStored('bad')
      sendStored('b')
      expect(channel().values).toEqual(['bad', 'bad', 'b'])
    })
  })

  describe('when a stored message was part of one lost connection, and then times out', () => {
    it('should not be a suspect at its next attempt', async () => {
      sendStored('a', 100)
      await loseConnection()
      await jest.advanceTimersByTimeAsync(100)
      sendStored('a')
      send('b')
      sendCopy('copy')
      expect(channel().values).toEqual(['a', 'a', 'b', 'copy'])
    })
  })

  describe('when a suspect is never answered', () => {
    const stuck = { exchange: 'stuck' }
    const waitPasses = async () => jest.advanceTimersByTimeAsync(3_000)

    it('should wait for it for a few seconds, then send the others', async () => {
      send('stuck', stuck)
      send('a')
      await loseConnection(brokerError(541))
      sendCopy('copy')
      await jest.advanceTimersByTimeAsync(2_999)
      expect(channel().values).toEqual(['stuck'])
      await jest.advanceTimersByTimeAsync(1)
      expect(channel().values).toEqual(['stuck', 'a'])
      channel().confirm('a')
      send('b')
      expect(channel().values).toEqual(['stuck', 'a', 'copy', 'b'])
      expect(results.has('stuck')).toEqual(false)
      channel().confirm('stuck')
      await settle()
      expect(results.get('stuck')).toEqual('resolved')
    })

    it('should wait once for all the suspects with the same destination', async () => {
      const values = Array.from({ length: 100 }, (_, i) => `stuck-${i}`)
      values.forEach(value => send(value, stuck))
      send('a')
      await loseConnection(brokerError(541))
      await waitPasses()
      expect(channel().values).toEqual(['stuck-0', 'a'])
      channel().confirm('a')
      expect(channel().values).toEqual(['stuck-0', 'a', ...values.slice(1)])
    })

    it('should still find the message the broker closes the connection for', async () => {
      send('stuck', stuck)
      send('bad')
      await loseConnection(brokerError(541))
      await waitPasses()
      expect(channel().values).toEqual(['stuck', 'bad'])
      await loseConnection(brokerError(541))
      expect(channel().values).toEqual(['bad'])
      await loseConnection(brokerError(541))
      expect(results.get('bad')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused
      })
      expect(channel().values).toEqual(['stuck'])
      expect(results.has('stuck')).toEqual(false)
    })

    it('should still find it when both go to the same queue', async () => {
      const values = ['stuck-1', 'stuck-2', 'bad']
      values.forEach(value => send(value, stuck))
      for (let passes = 0; passes < 20 && !results.has('bad'); passes++) {
        await waitPasses()
        // The broker closes the connection as soon as it's sent
        while (channel().values.includes('bad')) {
          await loseConnection(brokerError(541))
        }
        if (!passes) {
          send('a')
        }
      }
      expect(results.get('bad')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused
      })
      await waitPasses()
      await waitPasses()
      expect(channel().values.toSorted()).toEqual(['a', 'stuck-1', 'stuck-2'])
      expect(results.size).toEqual(1)
    })

    it('should not wait again for each stored message to the same queue', async () => {
      send('stuck', stuck)
      ;['a', 'b', 'c'].forEach(value => send(value))
      await loseConnection(brokerError(541))
      ;['1', '2', '3'].forEach(value =>
        track(
          `stored-${value}`,
          sut.publish(message(`stored-${value}`, stuck), 10_000)
        )
      )
      // One of them passes the first suspect
      await waitPasses()
      await waitPasses()
      for (const value of ['a', 'b', 'c']) {
        channel().confirm(value)
      }
      await settle()
      expect(['a', 'b', 'c'].map(value => results.get(value))).toEqual([
        'resolved',
        'resolved',
        'resolved'
      ])
    })

    it('should not refuse it for the connections that are lost while it waits', async () => {
      send('stuck', stuck)
      for (let losses = 0; losses < 20; losses++) {
        await waitPasses()
        await loseConnection()
      }
      expect(results.size).toEqual(0)
    })

    it('should not let one that timed out hold up a later suspect', async () => {
      sendStored('bad', 100)
      await loseConnection(brokerError(541))
      await jest.advanceTimersByTimeAsync(100)
      channel().confirm('bad')
      sendStored('suspect', 100)
      await loseConnection(brokerError(541))
      await jest.advanceTimersByTimeAsync(100)
      await loseConnection()
      track('stuck', sut.publish(message('stuck', stuck), 100))
      await jest.advanceTimersByTimeAsync(100)
      sendStored('suspect')
      send('a')
      await waitPasses()
      expect(channel().values).toEqual(['stuck', 'suspect'])
      channel().confirm('suspect')
      expect(channel().values).toEqual(['stuck', 'suspect', 'a'])
    })
  })

  describe('when a message was unconfirmed on a lost connection, and is then refused', () => {
    beforeEach(async () => {
      reply('a', 'queue')
      await loseConnection()
    })

    it('should say that it may arrive when it is nacked', async () => {
      channel().confirm('a', new Error('message nacked'))
      await settle()
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Nacked,
        mayArrive: true
      })
    })

    it('should say that it may arrive when the channel closes for it', async () => {
      channel().lose(brokerError(403))
      await settle()
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: true
      })
    })

    it('should not count a channel the broker closed for the same reason', async () => {
      ;['b', 'c'].forEach(value => reply(value, value))
      channel().confirm('a')
      channel().lose(brokerError(403))
      await settle()
      channel().lose(brokerError(403))
      await settle()
      expect(results.get('b')).toMatchObject({ mayArrive: false })
    })

    it('should say that it may arrive when its time is up before it is written again', async () => {
      disconnected()
      sendStored('b', 100)
      await loseConnection()
      await jest.advanceTimersByTimeAsync(100)
      expect(results.get('b')).toMatchObject({ mayArrive: true })
    })
  })

  describe('when a message is nacked by the queue it was sent straight to', () => {
    it('should say that it did not arrive', async () => {
      reply('a', 'queue')
      channel().confirm('a', new Error('message nacked'))
      await settle()
      expect(results.get('a')).toMatchObject({ mayArrive: false })
    })
  })

  describe('when a copy is refused', () => {
    it('should name the message, and say that it is a copy', async () => {
      track(
        'copy',
        sut.publishCopy({ ...message('copy'), isCopy: true }, () => true)
      )
      await sut.close(0)
      expect(results.get('copy')).toMatchObject({
        messageName: 'test-message',
        isCopy: true,
        message: expect.stringContaining('the copy of message test-message'),
        help: expect.stringContaining('still on the service queue')
      })
    })
  })

  describe('when every message is settled', () => {
    it('should leave no timers', async () => {
      sendStored('a')
      sendStored('bad')
      send('b')
      await loseConnection(brokerError(541))
      sut.limitSends(STOP_LIMIT)
      for (let i = 0; i < 3; i++) {
        channel().written.at(-1)!.confirm()
      }
      await settle()
      expect(results.size).toEqual(3)
      expect(jest.getTimerCount()).toEqual(0)
    })
  })

  describe('when many messages are sent', () => {
    beforeEach(async () => {
      create(2)
      await open()
    })

    it('should only leave so many unconfirmed', () => {
      ;['a', 'b', 'c', 'd'].forEach(value => send(value))
      expect(channel().values).toEqual(['a', 'b'])
      channel().confirm('a')
      expect(channel().values).toEqual(['a', 'b', 'c'])
    })

    it('should write copies first and past the limit, then stored messages', () => {
      ;['a', 'b', 'c'].forEach(value => send(value))
      sendStored('stored')
      sendCopy('copy')
      expect(channel().values).toEqual(['a', 'b', 'copy'])
      channel().confirmAll()
      expect(channel().values).toEqual(['a', 'b', 'copy', 'stored', 'c'])
    })

    it('should give the slot of a send that times out to another', async () => {
      sendStored('a', 100)
      sendStored('b', 100)
      send('c')
      await jest.advanceTimersByTimeAsync(100)
      expect(channel().values).toEqual(['a', 'b', 'c'])
    })
  })

  describe('when stored messages are sent while ordinary ones are suspects', () => {
    it('should send the stored suspects first, then let a new one pass every other suspect', async () => {
      ;['a', 'b', 'c'].forEach(value => send(value))
      sendStored('stored')
      channel().lose(brokerError(403))
      await settle()
      ;['new-1', 'new-2', 'new-3'].forEach(value => sendStored(value))
      for (let i = 0; i < 7; i++) {
        channel().written.at(-1)!.confirm()
      }
      expect(channel().values).toEqual([
        'stored',
        'new-1',
        'a',
        'new-2',
        'b',
        'new-3',
        'c'
      ])
    })
  })

  describe('when a copy is no longer needed', () => {
    it('should resolve without writing it', async () => {
      disconnected()
      let isNeeded = true
      sendCopy('a', () => isNeeded)
      await loseConnection()
      isNeeded = false
      reconnect()
      await settle()
      expect(channel().written).toHaveLength(0)
      expect(results.get('a')).toEqual('resolved')
    })
  })

  describe('when a mandatory message is returned', () => {
    it('should reject it with EndpointNotFound once it is confirmed', async () => {
      reply('a', 'missing-queue')
      channel().return('missing-queue', 'a')
      await settle()
      expect(results.size).toEqual(0)
      channel().confirm('a')
      await settle()
      expect(results.get('a')).toBeInstanceOf(EndpointNotFound)
      expect(results.get('a')).toMatchObject({ address: 'missing-queue' })
    })

    it('should not write another with the same key until it is confirmed', async () => {
      reply('a', 'queue', 'same-id')
      reply('b', 'queue', 'same-id')
      reply('c', 'other-queue', 'same-id')
      expect(channel().values).toEqual(['a', 'c'])
      channel().return('queue', 'same-id')
      channel().confirm('a')
      channel().confirm('b')
      await settle()
      expect(results.get('a')).toBeInstanceOf(EndpointNotFound)
      expect(results.get('b')).toEqual('resolved')
    })

    it('should not match a return after a timeout to the next message', async () => {
      const mandatory = {
        exchange: '',
        routingKey: 'queue',
        options: { messageId: 'same-id', mandatory: true }
      }
      track('a', sut.publish(message('a', mandatory), 100))
      await jest.advanceTimersByTimeAsync(100)
      send('b', mandatory)
      expect(channel().values).toEqual(['a'])
      channel().return('queue', 'same-id')
      channel().confirm('a')
      channel().confirm('b')
      await settle()
      expect(results.get('b')).toEqual('resolved')
    })
  })

  describe('when the broker blocks the connection', () => {
    beforeEach(() => {
      sut.setBlocked(true)
      sendStored('stored')
      sendCopy('copy')
      send('ordinary')
    })

    it('should only write ordinary messages, which nothing else sends', () => {
      expect(channel().values).toEqual(['ordinary'])
    })

    it('should write the rest once it is unblocked', () => {
      sut.setBlocked(false)
      expect(channel().values).toEqual(['ordinary', 'copy', 'stored'])
    })

    it('should write the rest on the next connection', async () => {
      await loseConnection()
      expect(channel().values).toEqual(['copy', 'stored', 'ordinary'])
    })
  })

  describe('when sends are limited because the bus stops', () => {
    const stopLimitPasses = async () =>
      jest.advanceTimersByTimeAsync(STOP_LIMIT)

    it('should reject a stored message, and never write it later', async () => {
      disconnected()
      await loseConnection()
      sendStored('a')
      sut.limitSends(STOP_LIMIT)
      await stopLimitPasses()
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped,
        mayArrive: false
      })
      reconnect()
      send('b')
      await settle()
      expect(channel().values).toEqual(['b'])
    })

    it('should reject a stored message in time while the connection is blocked', async () => {
      sut.setBlocked(true)
      sendStored('short', 1_000)
      sendStored('long')
      sut.limitSends(STOP_LIMIT)
      await jest.advanceTimersByTimeAsync(1_000)
      expect(results.get('short')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.TimedOut,
        mayArrive: false
      })
      await stopLimitPasses()
      expect(results.get('long')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped,
        mayArrive: false
      })
      expect(channel().written).toHaveLength(0)
    })

    it.each([
      ['does not answer', () => undefined],
      ['has blocked the connection', () => sut.setBlocked(true)]
    ])(
      'should never resolve a message before it is confirmed, while the broker %s',
      async (_name, breakBroker) => {
        breakBroker()
        send('a')
        sut.limitSends(STOP_LIMIT)
        await jest.advanceTimersByTimeAsync(HOUR)
        expect(results.size).toEqual(0)
        channel().confirm('a')
        await settle()
        expect(results.get('a')).toEqual('resolved')
      }
    )

    it('should warn once the limit passes, and then every minute, until they are confirmed', async () => {
      ;['a', 'b'].forEach(value => send(value))
      sut.limitSends(STOP_LIMIT)
      await jest.advanceTimersByTimeAsync(STOP_LIMIT - 1)
      verifyWarnings(WAITING, Times.never())
      await jest.advanceTimersByTimeAsync(1)
      verifyWarnings(WAITING, Times.once())
      logger.verify(
        l =>
          l.warn(
            It.isAnyString(),
            It.isObjectWith({ count: 2, messageNames: ['test-message'] })
          ),
        Times.once()
      )
      await jest.advanceTimersByTimeAsync(60_000)
      verifyWarnings(WAITING, Times.exactly(2))
      channel().confirmAll()
      await jest.advanceTimersByTimeAsync(HOUR)
      verifyWarnings(WAITING, Times.exactly(2))
    })

    it('should go on leaving only so many unconfirmed', async () => {
      create(1)
      await open()
      ;['a', 'b', 'c'].forEach(value => send(value))
      sut.limitSends(STOP_LIMIT)
      await stopLimitPasses()
      expect(channel().values).toEqual(['a'])
    })

    it('should send a message again that was written before the connection was lost', async () => {
      send('a')
      disconnected()
      await loseConnection()
      sut.limitSends(STOP_LIMIT)
      await jest.advanceTimersByTimeAsync(HOUR)
      expect(results.size).toEqual(0)
      reconnect()
      await settle()
      expect(channel().values).toEqual(['a'])
      channel().confirm('a')
      await settle()
      expect(results.get('a')).toEqual('resolved')
    })

    it('should go on waiting for an exchange check, then write the message', async () => {
      let checked: () => void = () => undefined
      send('a', {
        ensureExchange: async () => new Promise(resolve => (checked = resolve))
      })
      sut.limitSends(STOP_LIMIT)
      await stopLimitPasses()
      expect(results.size).toEqual(0)
      verifyWarnings(WAITING, Times.once())
      checked()
      await settle()
      expect(channel().values).toEqual(['a'])
    })

    it('should lift the limit when it starts again', async () => {
      send('a')
      sut.limitSends(STOP_LIMIT)
      await jest.advanceTimersByTimeAsync(STOP_LIMIT - 1)
      sut.limitSends(undefined)
      await jest.advanceTimersByTimeAsync(HOUR)
      expect(results.size).toEqual(0)
      verifyWarnings(WAITING, Times.never())
    })
  })

  describe('when the broker refuses the topology', () => {
    const waiting: TopologyRefusal = { queueName: 'orders', isTemporary: true }
    const refused: TopologyRefusal = {
      queueName: 'orders',
      isTemporary: false,
      error: brokerError(406)
    }
    const sendHandled = (value: string) => send(value, { exchange: 'handled' })

    beforeEach(open)

    describe('and it may pass', () => {
      beforeEach(async () => {
        refusal = waiting
        sendHandled('a')
        sendHandled('b')
        send('other')
        await settle()
      })

      it('should only write the messages that need no topology', () => {
        expect(channel().values).toEqual(['other'])
        expect(sut.heldCount).toEqual(2)
      })

      it('should write the others in order once it is accepted', async () => {
        refusal = undefined
        sendHandled('c')
        sut.topologyChanged()
        await settle()
        expect(channel().values).toEqual(['other', 'c', 'a', 'b'])
      })

      it('should reject them once somebody has to fix it', async () => {
        refusal = refused
        sut.topologyChanged()
        await settle()
        expect(results.get('a')).toBeInstanceOf(RabbitMqTopologyRefused)
        expect(results.get('b')).toMatchObject({ mayArrive: false })
        expect(sut.heldCount).toEqual(0)
      })

      it('should send them after what the connection is lost with', async () => {
        refusal = undefined
        await loseConnection()
        expect(channels).toHaveLength(2)
        expect(channel().values).toEqual(['other', 'a', 'b'])
      })

      it('should reject them when it closes', async () => {
        channel().confirmAll()
        await sut.close(STOP_LIMIT)
        expect(results.get('a')).toMatchObject({
          reason: RabbitMqNotConfirmedReason.Stopped
        })
      })
    })

    describe('and a message was unconfirmed on a lost connection', () => {
      beforeEach(async () => {
        sendHandled('a')
        await settle()
        refusal = refused
        await loseConnection()
      })

      it('should reject it, saying that it may arrive', () => {
        expect(results.get('a')).toBeInstanceOf(RabbitMqTopologyRefused)
        expect(results.get('a')).toMatchObject({
          queueName: 'orders',
          mayArrive: true
        })
      })
    })

    describe('and a message that waits is a suspect', () => {
      beforeEach(async () => {
        sendHandled('suspect')
        await settle()
        refusal = waiting
        send('b')
        await settle()
        await loseConnection(brokerError(501))
        channel().confirmAll()
        await settle()
      })

      it('should not hold up the others', async () => {
        send('c')
        send('d')
        await settle()
        expect(channel().values).toEqual(['b', 'c', 'd'])
      })

      it('should be sent alone again once the topology is accepted', async () => {
        refusal = undefined
        sut.topologyChanged()
        send('c')
        await settle()
        expect(channel().values).toEqual(['b', 'suspect'])
      })
    })
  })

  describe('when it closes', () => {
    it('should write ordinary messages, reject stored ones and wait for the confirms', async () => {
      create(1)
      await open()
      const last = channel()
      ;['a', 'b'].forEach(value => send(value))
      sendStored('stored')
      let isClosed = false
      const closed = sut.close(STOP_LIMIT).then(() => {
        isClosed = true
      })
      await settle()
      expect(last.values).toEqual(['a', 'b'])
      expect(results.get('stored')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped,
        mayArrive: false
      })
      expect(isClosed).toEqual(false)
      last.confirmAll()
      await closed
      expect(results.get('a')).toEqual('resolved')
      expect(results.get('b')).toEqual('resolved')
    })

    it('should reject new sends at once', async () => {
      await sut.close(0)
      send('a')
      await settle()
      expect(results.get('a')).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped,
        mayArrive: false
      })
    })

    it('should reject what is not confirmed by the deadline', async () => {
      send('a')
      const closed = sut.close(STOP_LIMIT)
      await jest.advanceTimersByTimeAsync(5_000)
      await closed
      expect(results.get('a')).toMatchObject({ mayArrive: true })
    })

    describe('and the connection is blocked', () => {
      let isClosed: boolean
      let closed: Promise<unknown>

      beforeEach(() => {
        isClosed = false
        sut.setBlocked(true)
      })

      const close = async () => {
        closed = sut.close(STOP_LIMIT).then(() => (isClosed = true))
        await settle()
      }

      it('should not wait when nothing would be lost', async () => {
        sendStored('stored')
        sendCopy('copy')
        await close()
        expect(isClosed).toEqual(true)
        expect(channel().isClosed).toEqual(false)
        expect(results.get('stored')).toMatchObject({ mayArrive: false })
        expect(results.get('copy')).toMatchObject({ mayArrive: false })
      })

      it('should wait for ordinary messages for as long as it takes, with a warning', async () => {
        send('a')
        await close()
        await jest.advanceTimersByTimeAsync(59_999)
        verifyWarnings(WAITING, Times.once())
        await jest.advanceTimersByTimeAsync(HOUR)
        expect(isClosed).toEqual(false)
        expect(results.size).toEqual(0)

        sut.setBlocked(false)
        channel().confirm('a')
        await closed
        expect(results.get('a')).toEqual('resolved')
        expect(jest.getTimerCount()).toEqual(0)
      })

      it('should give them the whole limit once it is unblocked', async () => {
        send('a')
        await close()
        await jest.advanceTimersByTimeAsync(HOUR)
        sut.setBlocked(false)
        await jest.advanceTimersByTimeAsync(STOP_LIMIT - 1)
        expect(results.size).toEqual(0)
        await jest.advanceTimersByTimeAsync(1)
        await closed
        expect(results.get('a')).toMatchObject({
          reason: RabbitMqNotConfirmedReason.Stopped,
          mayArrive: true
        })
      })

      it('should reject them if the connection is lost', async () => {
        send('a')
        await close()
        await loseConnection()
        await closed
        expect(results.get('a')).toMatchObject({ mayArrive: true })
      })
    })

    it('should reject what the connection is lost with', async () => {
      send('a')
      const closed = sut.close(STOP_LIMIT)
      channel().lose()
      await closed
      expect(results.get('a')).toMatchObject({ mayArrive: true })
      expect(channels).toHaveLength(1)
    })
  })
})
