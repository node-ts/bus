import { Command } from './command'
import { defineCommand } from './define-command'
import { MessageSchemaMismatch, MessageSchemaNotRecognized } from './error'
import { MessageDeclaration, MessageOf } from './message-declaration'
import { StandardSchema, StandardSchemaResult } from './standard-schema'

const PlaceOrder = defineCommand('test/place-order')<{
  orderId: string
  placedAt: Date
  note?: string
}>()
type PlaceOrder = MessageOf<typeof PlaceOrder>

const Ping = defineCommand('test/ping', { version: 3 })()

/** A schema that returns, or throws, what it's given */
const schemaOf = (
  validate: (value: any) => unknown
): StandardSchema<{ orderId: string }> => ({
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: validate as () => StandardSchemaResult<{ orderId: string }>
  }
})

const catchError = (action: () => unknown): unknown => {
  try {
    action()
  } catch (error) {
    return error
  }
  return undefined
}

describe('defineCommand', () => {
  describe('when creating a command', () => {
    let sut: PlaceOrder
    const data = { orderId: '1', placedAt: new Date(1) }

    beforeAll(() => {
      sut = PlaceOrder(data)
    })

    it('should copy its fields and add $name and $version', () => {
      expect(sut).toEqual({
        orderId: '1',
        placedAt: new Date(1),
        $name: 'test/place-order',
        $version: 0
      })
      expect(sut).not.toBe(data)
    })

    it('should create a plain object', () => {
      expect(Object.getPrototypeOf(sut)).toBe(Object.prototype)
    })

    it('should be a command', () => {
      const command: Command = sut
      expect(command.$name).toEqual(PlaceOrder.NAME)
    })
  })

  describe('when creating a command without fields', () => {
    let sut: MessageOf<typeof Ping>

    beforeAll(() => {
      sut = Ping()
    })

    it('should use the given version', () => {
      expect(sut).toEqual({ $name: 'test/ping', $version: 3 })
    })
  })

  describe('when reading the definition', () => {
    it('should have the $name as its NAME', () => {
      const name: 'test/place-order' = PlaceOrder.NAME
      expect(name).toEqual('test/place-order')
    })

    it('should have no prototype, so the bus can tell it from a message class', () => {
      expect(PlaceOrder.prototype).toBeUndefined()
    })

    it('should be a message declaration', () => {
      const declaration: MessageDeclaration<PlaceOrder> = PlaceOrder
      expect(declaration.NAME).toEqual(PlaceOrder.NAME)
    })
  })

  describe('when the fields are wrong', () => {
    let sut: unknown[]

    beforeAll(() => {
      // The @ts-expect-error lines fail the type check if the fields were accepted
      sut = [
        // @ts-expect-error placedAt is required
        PlaceOrder({ orderId: '1' }),
        // @ts-expect-error orderId is a string
        PlaceOrder({ orderId: 1, placedAt: new Date() }),
        // @ts-expect-error a command with required fields needs them
        PlaceOrder()
      ]
    })

    it('should not type check, though the fields are not validated at runtime', () => {
      expect(sut).toEqual([
        { orderId: '1', $name: 'test/place-order', $version: 0 },
        {
          orderId: 1,
          placedAt: expect.any(Date),
          $name: 'test/place-order',
          $version: 0
        },
        { $name: 'test/place-order', $version: 0 }
      ])
    })
  })

  describe('when declaring a command with a schema', () => {
    const checked: unknown[] = []
    const schema = schemaOf(value => {
      checked.push(value)
      return { value: { orderId: 'transformed' } }
    })
    const sut = defineCommand('test/with-schema', { version: 2 })(schema)
    let command: ReturnType<typeof sut>

    beforeAll(() => {
      command = sut({
        orderId: '1',
        // As when a received command is copied
        ...({ $name: 'test/other', $version: 1 } as {})
      })
    })

    it('should create it from the fields it is given, not the output', () => {
      expect(command).toEqual({
        orderId: '1',
        $name: 'test/with-schema',
        $version: 2
      })
    })

    it('should not show the schema $name and $version', () => {
      expect(checked).toEqual([{ orderId: '1' }])
    })

    it('should have the schema, the $name and no prototype', () => {
      expect(sut.schema).toBe(schema)
      expect(sut.NAME).toEqual('test/with-schema')
      expect((sut as { prototype?: unknown }).prototype).toBeUndefined()
    })
  })

  describe('when a schema does not accept the fields', () => {
    const issue = (...path: PropertyKey[]) => ({ message: 'Secret', path })

    it.each<[string, (value: unknown) => unknown, string]>([
      [
        'issues in one field',
        () => ({ issues: [issue('lines', 0, 'secret'), issue('lines', 1)] }),
        '2 issues, in lines'
      ],
      [
        'issues in several fields',
        () => ({
          issues: [
            issue('a'),
            { message: 'Secret', path: [{ key: 'b' }] },
            issue('c')
          ]
        }),
        '3 issues, in a, b and c'
      ],
      [
        'issues in no field, or one that may be data',
        () => ({
          issues: [
            { message: 'Secret' },
            issue(),
            issue(0),
            issue(Symbol('secret')),
            issue('secret@example.com')
          ]
        }),
        '5 issues'
      ],
      [
        'an error',
        () => {
          throw new Error('Secret')
        },
        'its schema threw'
      ],
      ['nothing', () => undefined, 'its schema threw'],
      [
        'a promise',
        async () => ({ value: {} }),
        "its schema returned a promise, so it's async or one of its transforms threw"
      ],
      [
        'an array',
        () => ({ value: ['secret'] }),
        "its schema's output isn't an object"
      ],
      ['null', () => ({ value: null }), "its schema's output isn't an object"]
    ])(
      'should throw when it returns %s, without the values',
      (_, validate, reason) => {
        const sut = defineCommand('test/refused')(schemaOf(validate))
        const error = catchError(() => sut({ orderId: '1' }))
        expect(error).toBeInstanceOf(MessageSchemaMismatch)
        expect((error as Error).message).toEqual(
          `test/refused doesn't match its schema: ${reason}`
        )
        expect(JSON.stringify(error)).not.toMatch(/secret/i)
        expect((error as Error).cause).toBeUndefined()
      }
    )
  })

  describe('when something else is passed as the schema', () => {
    const schema = schemaOf(value => ({ value }))

    it.each<[string, () => unknown, string]>([
      [
        'undefined, as in a circular import',
        () => defineCommand('test/a')(undefined as never),
        "it's undefined"
      ],
      [
        'an object',
        () => defineCommand('test/a')({ orderId: 'string' } as never),
        "it doesn't implement Standard Schema"
      ],
      [
        'the schema in the place of the options',
        () => defineCommand('test/a', schema as {}),
        'it was passed as the options'
      ],
      [
        'a schema that is a function, in the place of the options',
        () =>
          defineCommand('test/a', Object.assign(() => undefined, schema) as {}),
        'it was passed as the options'
      ]
    ])('should throw for %s', (_, declare, problem) => {
      expect(catchError(declare)).toMatchObject({
        message: `The schema of test/a can't be used: ${problem}`
      })
      expect(declare).toThrow(MessageSchemaNotRecognized)
    })

    it('should accept options that are undefined', () => {
      expect(defineCommand('test/a', undefined)()()).toEqual({
        $name: 'test/a',
        $version: 0
      })
    })
  })
})
