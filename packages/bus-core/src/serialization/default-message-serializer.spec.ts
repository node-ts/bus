import { Message, MessageTypes } from '@node-ts/bus-messages'
import { inspect } from 'node:util'
import { DefaultHandlerRegistry } from '../handler'
import { randomWords } from '../test'
import { ClassConstructor } from '../util'
import { DefaultMessageSerializer } from './default-message-serializer'
import { ReceivedMessageInvalid } from './error'
import { JsonSerializer } from './json-serializer'
import { Serializer } from './serializer'

class DummyMessage {
  $name = 'bluh'
  $version = 1
  value: string

  constructor(s: string) {
    this.value = s
  }
}

class ToxicSerializer implements Serializer {
  serialize<ObjectType extends object>(obj: ObjectType): string {
    return (obj as Message).$name
  }

  deserialize<ObjectType extends object>(
    serialized: string,
    classType: ClassConstructor<ObjectType>
  ): ObjectType {
    return new classType(serialized)
  }

  toPlain<T extends object>(_: T): object {
    return {}
  }

  toClass<T extends object>(_: object, __: ClassConstructor<T>): T {
    return {} as T
  }
}

describe('DefaultMessageSerializer', () => {
  const serializer = new ToxicSerializer()
  const messageSerializer = new DefaultMessageSerializer(
    serializer,
    new DefaultHandlerRegistry(),
    { messages: {}, types: {} }
  )

  it('should use underlying serializer to serialize', () => {
    const message = new DummyMessage('a')
    const result = messageSerializer.serialize(message)
    expect(result).toBe(message.$name)
  })

  it('should use underlying deserializer to deserialize', () => {
    const msg = new DummyMessage(randomWords())
    const raw = JSON.stringify(msg)

    const result = messageSerializer.deserialize(raw) as DummyMessage
    expect(result.value).toBe(msg.value)
  })

  describe('when deserializing a message in the message types but with no handler', () => {
    const UNHANDLED_NAME = '@node-ts/bus-core/test-unhandled-registered'
    const payload = JSON.stringify({
      $name: UNHANDLED_NAME,
      $version: 0,
      at: '2020-01-01T00:00:00.000Z'
    })

    const messageTypes: MessageTypes = {
      messages: { [UNHANDLED_NAME]: 'Unhandled' },
      types: { Unhandled: { fields: { at: 'Date' } } }
    }

    describe('with the default serializer', () => {
      let result: { at: unknown }

      beforeAll(() => {
        const sut = new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          messageTypes
        )
        result = sut.deserialize(payload) as Message & { at: unknown }
      })

      it('should restore it as a plain object', () => {
        expect(Object.getPrototypeOf(result)).toBe(Object.prototype)
        expect(result.at).toEqual(new Date('2020-01-01T00:00:00.000Z'))
      })
    })

    describe('with a custom serializer', () => {
      let result: { at: unknown }

      beforeAll(() => {
        const sut = new DefaultMessageSerializer(
          new ToxicSerializer(),
          new DefaultHandlerRegistry(),
          messageTypes
        )
        result = sut.deserialize(payload) as Message & { at: unknown }
      })

      it('should parse it without the custom serializer, as for any message without a handler', () => {
        expect(result).toEqual(JSON.parse(payload))
      })
    })
  })

  describe.each([
    ['text that is not JSON', 'recognisable text', "isn't JSON"],
    ['null', 'null', "isn't an object"],
    ['a JSON string', '"recognisable text"', "isn't an object"]
  ])('when deserializing %s', (_, body, problem) => {
    let error: unknown

    beforeAll(() => {
      try {
        messageSerializer.deserialize(body)
      } catch (caught) {
        error = caught
      }
    })

    it('should throw ReceivedMessageInvalid', () => {
      expect(error).toBeInstanceOf(ReceivedMessageInvalid)
      expect((error as ReceivedMessageInvalid).problem).toContain(problem)
    })

    it('should not quote the message', () => {
      expect(inspect(error)).not.toContain('recognisable')
    })
  })
})
