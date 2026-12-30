import { PublishCommand, SNSClient } from '@aws-sdk/client-sns'
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import {
  DefaultHandlerRegistry,
  DefaultMessageSerializer,
  JsonSerializer,
  Logger,
  MessageNotSendable,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { Command, MessageAttributes } from '@node-ts/bus-messages'
import { It, Mock } from 'typemoq'
import {
  fromMessageAttributeMap,
  SqsTransport,
  toMessageAttributeMap
} from './sqs-transport'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

class TestText extends Command {
  static NAME = '@node-ts/bus-sqs/test-text'
  $name = TestText.NAME
  $version = 0

  constructor(readonly text = '') {
    super()
  }
}

const DESTINATION = 'https://sqs.us-east-1.amazonaws.com/123456789012/requester'
const SNS_LIMIT = 262_144
const SQS_LIMIT = 1_048_576

const attributesWith = (
  attributes: Partial<MessageAttributes>
): MessageAttributes => ({
  attributes: {},
  stickyAttributes: {},
  ...attributes
})

const sticky = (name: string, value: unknown = 'x'): MessageAttributes =>
  attributesWith({ stickyAttributes: { [name]: value as string } })

describe('SqsTransport sendable messages', () => {
  const logger = () => Mock.ofType<Logger>().object
  let published: PublishCommand[]
  let replied: SendMessageCommand[]
  let snsError: Error | undefined
  let sqsError: Error | undefined

  const createSut = async (
    configuration: Partial<SqsTransportConfiguration> = {}
  ): Promise<SqsTransport> => {
    published = []
    replied = []
    snsError = undefined
    sqsError = undefined
    const sns = Mock.ofType<SNSClient>()
    sns
      .setup(async s => s.send(It.isAny() as PublishCommand, It.isAny()))
      .returns(async command => {
        published.push(command as PublishCommand)
        if (snsError) {
          throw snsError
        }
        return { $metadata: {} }
      })
    const sqs = Mock.ofType<SQSClient>()
    sqs.setup(s => s.config).returns(() => undefined as never)
    sqs
      .setup(async s => s.send(It.isAny() as SendMessageCommand, It.isAny()))
      .returns(async command => {
        replied.push(command as SendMessageCommand)
        if (sqsError) {
          throw sqsError
        }
        return { $metadata: {} } as never
      })
    const sut = new SqsTransport(
      {
        awsAccountId: '123456789012',
        awsRegion: 'us-east-1',
        queueName: 'service',
        ...configuration
      },
      sqs.object,
      sns.object
    )
    sut.prepare({
      loggerFactory: logger,
      messageSerializer: new DefaultMessageSerializer(
        new JsonSerializer(),
        new DefaultHandlerRegistry(),
        { messages: {}, types: {} }
      )
    })
    await sut.initialize({
      handledMessageNames: [],
      topicIdentifiers: [],
      sendOnly: false,
      isHandled: () => false,
      verifyResources: false,
      autoProvision: false
    })
    return sut
  }

  let sut: SqsTransport
  beforeEach(async () => {
    sut = await createSut()
  })

  const check = (
    attributes: MessageAttributes,
    message: Command = new TestText(),
    destination?: string
  ) =>
    sut.assertSendable({
      message,
      attributes,
      headers: {},
      ...(destination ? { destination } : {})
    })

  const errorOf = (act: () => void): MessageNotSendable => {
    try {
      act()
    } catch (error) {
      expect(error).toBeInstanceOf(MessageNotSendable)
      return error as MessageNotSendable
    }
    throw new Error('Expected the message to be refused')
  }

  describe('when a message is sent or published', () => {
    it.each([
      ['a space', 'a b'],
      ['a slash', 'a/b'],
      ['a letter outside ASCII', 'é'],
      ['a line break at its end', 'a\n'],
      ['a period at its end', 'a.'],
      ['a period at its start', '.a'],
      ['two periods in a row', 'a..b'],
      ['nothing in it', '']
    ])('should refuse an attribute whose name has %s', (_, name) => {
      const error = errorOf(() => check(sticky(name)))
      expect(error.message).toContain(
        `SqsTransport can't send ${TestText.NAME}: the name of its sticky attribute ${JSON.stringify(name)}`
      )
      errorOf(() => check(attributesWith({ attributes: { [name]: 1 } })))
    })

    it.each(['a', 'a-b_c.D9', 'AWS.x', '__proto__x'])(
      'should accept an attribute named %s',
      name => expect(() => check(sticky(name))).not.toThrow()
    )

    it('should refuse a header whose name SNS does not allow', () => {
      const { message } = errorOf(() =>
        sut.assertSendable({
          message: new TestText(),
          attributes: attributesWith({}),
          headers: { 'x y': 1 }
        })
      )
      expect(message).toContain('the name of its header "x y"')
    })

    it('should accept a name of 256 characters with its prefix, and refuse a longer one', () => {
      const longest = 'n'.repeat(256 - 'stickyAttributes.'.length)
      expect(() => check(sticky(longest))).not.toThrow()
      const { message } = errorOf(() => check(sticky(`${longest}n`)))
      expect(message).toContain('257 characters')
      // Shortened, so a sender can't flood the logs
      expect(message).toContain('n'.repeat(100))
      expect(message).not.toContain('n'.repeat(101))
    })

    it.each<[string, MessageAttributes]>([
      ['a sticky attribute', sticky('empty', [])],
      [
        'a correlation id',
        attributesWith({ correlationId: [] as unknown as string })
      ]
    ])('should refuse %s with no text', (_, attributes) => {
      expect(errorOf(() => check(attributes)).message).toContain('is empty')
    })

    it('should refuse those a request can carry in its envelope', () => {
      const received = fromMessageAttributeMap({
        'stickyAttributes.empty': {
          Type: 'String',
          Value: [] as unknown as string
        },
        'stickyAttributes.number': { Type: 'Number', Value: 'abc' }
      })
      const { empty, number } = received.stickyAttributes
      errorOf(() => check(sticky('empty', empty)))
      expect(errorOf(() => check(sticky('number', number))).message).toContain(
        'its sticky attribute "number" is a number SNS'
      )
    })

    it.each([NaN, Infinity, -Infinity])('should refuse the number %s', value =>
      expect(errorOf(() => check(sticky('number', value))).message).toContain(
        'its sticky attribute "number" is a number SNS'
      )
    )

    it.each([
      ['an emoji', '😀'],
      ['a lone surrogate', 'a\ud800']
    ])('should refuse %s in an attribute', (_, value) => {
      const error = errorOf(() => check(sticky('text', value)))
      expect(error.message).toContain('its sticky attribute "text"')
      expect(error.message).not.toContain(value)
      expect(
        errorOf(() => check(attributesWith({ correlationId: value }))).message
      ).toContain('its correlationId')
    })

    it.each<[string, unknown]>([
      ['a control character', 'a\u0001'],
      ['a noncharacter', 'a\uffff'],
      ['text outside ASCII', 'żółć 漢字'],
      ['a time in milliseconds', 1_767_000_000_000],
      ['a very large number', 1e300],
      ['a boolean', false],
      ['an empty string, which is left out', '']
    ])('should accept %s in an attribute', (_, value) =>
      expect(() => check(sticky('ok', value))).not.toThrow()
    )

    it('should accept an emoji, a noncharacter and a lone surrogate in the body', () =>
      expect(() =>
        check(attributesWith({}), new TestText('😀 \uffff \ud800'))
      ).not.toThrow())

    describe('and its size is near the limit', () => {
      const emptyBody = JSON.stringify({ ...new TestText() }).length

      it('should count the body and the name, type and value of each attribute in bytes', () => {
        const attributes = attributesWith({
          correlationId: 'é',
          attributes: { count: 12, flag: true }
        })
        const attributesSize =
          'correlationId'.length +
          'String'.length +
          2 +
          ('attributes.count'.length + 'Number'.length + 2) +
          ('attributes.flag'.length + 'String.boolean'.length + 4)
        const most = SNS_LIMIT - emptyBody - attributesSize

        expect(() =>
          check(attributes, new TestText('x'.repeat(most)))
        ).not.toThrow()
        const error = errorOf(() =>
          check(attributes, new TestText('x'.repeat(most + 1)))
        )
        expect(error.message).toContain('262145 bytes')
        expect(error.message).toContain('262144. The largest part is its body')
        expect(error.help).toContain('maxMessageSize')
      })

      it('should refuse a sticky attribute that is too large on its own', () => {
        expect(
          errorOf(() => check(sticky('large', 'x'.repeat(SNS_LIMIT)))).message
        ).toContain('The largest part is its sticky attribute "large"')
      })

      it('should allow more when maxMessageSize is raised', async () => {
        sut = await createSut({ maxMessageSize: SQS_LIMIT })
        expect(() =>
          check(sticky('large', 'x'.repeat(SNS_LIMIT)))
        ).not.toThrow()
        errorOf(() => check(sticky('large', 'x'.repeat(SQS_LIMIT))))
      })
    })

    it('should accept a $name of 99 characters, and refuse a longer one', () => {
      const checkName = (length: number) =>
        check(attributesWith({}), { $name: 'n'.repeat(length), $version: 0 })
      expect(() => checkName(99)).not.toThrow()
      const error = errorOf(() => checkName(100))
      expect(error.message).toContain('its $name is 100 characters')
      expect(error.help).toContain('NAME')
    })

    it('should be checked by send() and publish() too, before any request', async () => {
      const refused = [sticky('a b')] as const
      await expect(sut.send(new TestText(), ...refused)).rejects.toBeInstanceOf(
        MessageNotSendable
      )
      await expect(
        sut.publish(new TestText() as never, ...refused)
      ).rejects.toBeInstanceOf(MessageNotSendable)
      expect(published).toEqual([])
    })

    it.each(['InvalidParameterException', 'InvalidParameterValueException'])(
      'should throw MessageNotSendable when SNS answers %s',
      async name => {
        const text = 'Invalid parameter: Value a-secret is invalid'
        snsError = Object.assign(new Error(text), { name })
        const error = await sut
          .send(new TestText(), sticky('ok'))
          .catch((e: unknown) => e)
        expect(error).toBeInstanceOf(MessageNotSendable)
        expect(error).toMatchObject({ cause: snsError })
        expect((error as Error).message).toContain(
          `SNS refused it as invalid (${name})`
        )
        expect((error as Error).message).not.toContain('a-secret')
      }
    )

    it.each([
      ['the topic', 'InvalidParameterException', 'Invalid parameter: TopicArn'],
      [
        'a FIFO topic',
        'InvalidParameterException',
        'Invalid parameter: The MessageGroupId parameter is required for FIFO topics'
      ],
      [
        'the deduplication of a FIFO topic',
        'InvalidParameterException',
        'Invalid parameter: The topic should either have ContentBasedDeduplication enabled or MessageDeduplicationId provided explicitly'
      ],
      ['throttling', 'ThrottledException', 'Rate exceeded']
    ])(
      'should rethrow an error about %s, which can be fixed without changing the message',
      async (_, name, message) => {
        snsError = Object.assign(new Error(message), { name })
        await expect(sut.send(new TestText(), sticky('ok'))).rejects.toBe(
          snsError
        )
      }
    )

    it('should reject one about permissions as a topic that can be provisioned, rather than an unsendable message', async () => {
      snsError = Object.assign(new Error('Not authorized'), {
        name: 'AuthorizationErrorException'
      })
      const rejection = await sut
        .send(new TestText(), sticky('ok'))
        .catch((error: unknown) => error)
      expect(rejection).toBeInstanceOf(ResourcesNotProvisioned)
      expect(rejection).toMatchObject({
        messageName: TestText.NAME,
        cause: snsError
      })
    })
  })

  describe('when a message is a reply', () => {
    const checkReply = (
      attributes: MessageAttributes,
      message?: Command
    ): void => check(attributes, message, DESTINATION)

    it.each<[string, MessageAttributes]>([
      ['a name SNS does not allow', sticky('a b')],
      ['an emoji', sticky('text', '😀')],
      ['a lone surrogate', sticky('text', '\ud800')],
      ['a control character', sticky('text', '\u0001')],
      ['no text', sticky('empty', [])],
      ['a number that is not finite', sticky('number', NaN)],
      ['more than SNS allows', sticky('large', 'x'.repeat(SNS_LIMIT))]
    ])('should accept an attribute with %s', (_, attributes) =>
      expect(() => checkReply(attributes)).not.toThrow()
    )

    it.each(['\ufffe', '\uffff'])(
      'should refuse a character SQS does not allow, naming where it is',
      character => {
        expect(
          errorOf(() => checkReply(sticky('text', character))).message
        ).toContain('its sticky attribute "text"')
        expect(
          errorOf(() => checkReply(sticky(`a${character}`))).message
        ).toContain('sticky attribute')
        expect(
          errorOf(() => checkReply(attributesWith({}), new TestText(character)))
            .message
        ).toContain('its body')
      }
    )

    it.each(['\ufffe', '\uffff'])(
      'should escape a character SQS does not allow in the error, so the error can be written on a dead letter',
      character => {
        const { message } = errorOf(() => checkReply(sticky(`a${character}`)))
        expect(message).not.toContain(character)
        expect(message).toContain(
          `"a\\u${character.charCodeAt(0).toString(16)}"`
        )
        expect(
          errorOf(() => check(sticky(`a${character}`))).message
        ).not.toContain(character)
      }
    )

    it('should accept 1 MiB in all, and refuse more', async () => {
      const send = async (length: number) =>
        sut.sendToAddress(DESTINATION, new TestText('x'.repeat(length)))
      await send(0)
      const most = SQS_LIMIT - replied[0].input.MessageBody!.length

      await send(most)
      expect(Buffer.byteLength(replied[1].input.MessageBody!)).toEqual(
        SQS_LIMIT
      )
      await expect(send(most + 1)).rejects.toBeInstanceOf(MessageNotSendable)
      expect(replied).toHaveLength(2)
    })

    it('should name an attribute that is too large on its own', () =>
      expect(
        errorOf(() => checkReply(sticky('large', 'x'.repeat(SQS_LIMIT))))
          .message
      ).toContain('The largest part is its sticky attribute "large"'))

    it('should send one with a sticky attribute named a b', async () => {
      await sut.sendToAddress(DESTINATION, new TestText(), sticky('a b'))
      expect(replied).toHaveLength(1)
    })

    it('should throw MessageNotSendable when SQS refuses what is in it', async () => {
      sqsError = Object.assign(new Error('Message must be shorter'), {
        name: 'InvalidParameterValue'
      })
      await expect(
        sut.sendToAddress(DESTINATION, new TestText())
      ).rejects.toBeInstanceOf(MessageNotSendable)
    })
  })

  describe('when a correlation id from an envelope is a number', () => {
    it('should be sent as text', () => {
      expect(
        toMessageAttributeMap(
          attributesWith({ correlationId: 123 as unknown as string })
        ).correlationId
      ).toEqual({ DataType: 'String', StringValue: '123' })
    })
  })
})
