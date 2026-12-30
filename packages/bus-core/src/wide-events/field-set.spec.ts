import { FieldSet } from './field-set'
import { TelemetryFields } from './telemetry-fields'

const recorded = (...added: unknown[]): Record<string, unknown> => {
  const sut = new FieldSet()
  added.forEach(fields => sut.add(fields as TelemetryFields))
  return sut.toObject()
}

const revokedProxy = (): unknown => {
  const { proxy, revoke } = Proxy.revocable({ a: 1 }, {})
  revoke()
  return proxy
}

describe('FieldSet', () => {
  describe('when values of every type are added', () => {
    it.each([
      ['a string', 'a', 'a'],
      ['a number', 1.5, 1.5],
      ['a boolean', false, false],
      ['null', null, null],
      ['a bigint', 12n, '12'],
      ['NaN', NaN, 'NaN'],
      ['Infinity', -Infinity, '-Infinity'],
      ['a Date', new Date(0), '1970-01-01T00:00:00.000Z'],
      ['an invalid Date', new Date(NaN), 'Invalid Date'],
      [
        'a Date whose toISOString() returns an object',
        Object.assign(new Date(0), { toISOString: () => ({ a: 1n }) }),
        '1970-01-01T00:00:00.000Z'
      ],
      ['an object', { a: 1 }, '[Unsupported: object]'],
      ['an array', ['a'], '[Unsupported: object]'],
      ['a function', () => undefined, '[Unsupported: function]'],
      ['a symbol', Symbol('a'), '[Unsupported: symbol]']
    ])('should record %s as JSON can hold it', (_name, value, expected) => {
      expect(recorded({ field: value })).toEqual({ field: expected })
    })
  })

  describe('when a name is added again', () => {
    it('should keep the later value, unless that is undefined', () => {
      expect(recorded({ a: 1, b: 1 }, { a: 2, b: undefined })).toEqual({
        a: 2,
        b: 1
      })
    })
  })

  describe('when a name is that of a property of every object', () => {
    it('should record it like any other', () => {
      const fields = recorded(JSON.parse('{ "__proto__": "a" }'))
      expect(Object.entries(fields)).toEqual([['__proto__', 'a']])
    })
  })

  describe('when names and text are too long', () => {
    it('should cut them off', () => {
      const [[name, value]] = Object.entries(
        recorded({ ['n'.repeat(300)]: 'v'.repeat(2_000) })
      )
      expect(name).toHaveLength(200)
      expect(value).toHaveLength(1_000)
      expect(value).toMatch(/v…$/)
    })
  })

  describe('when too many fields are added', () => {
    it('should keep the first 50, count the rest, and still update those it has', () => {
      const sut = new FieldSet()
      for (let index = 0; index < 60; index++) {
        sut.add({ [`field${index}`]: index })
      }
      sut.add({ field0: 'updated' })
      expect(Object.keys(sut.toObject())).toHaveLength(50)
      expect(sut.toObject().field0).toEqual('updated')
      expect(sut.dropped).toEqual(10)
    })
  })

  describe('when reading one of the fields throws', () => {
    it('should say so, and keep the others', () => {
      const fields = {
        a: 1,
        get b() {
          throw new Error('Unreadable')
        },
        c: 3
      }
      expect(recorded(fields)).toEqual({ a: 1, b: '[Unreadable]', c: 3 })
    })
  })

  describe('when it is given something that is not fields', () => {
    it.each([
      ['nothing', undefined],
      ['null', null],
      ['a revoked proxy', revokedProxy()]
    ])('should not throw for %s', (_name, fields) => {
      expect(recorded(fields)).toEqual({})
    })
  })
})
