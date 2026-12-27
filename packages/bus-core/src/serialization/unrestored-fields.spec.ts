import { Command, defineEvent, MessageOf } from '@node-ts/bus-messages'
import { WorkflowState } from '../workflow'
import { UnrestoredFields } from './unrestored-fields'

type Equal<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
    ? true
    : false

/**
 * Compiles only when what JSON can't restore in `TActual` is exactly `TExpected`
 */
const check = <TActual, TExpected>(
  ..._matches: Equal<TActual, TExpected> extends true
    ? []
    : [{ expected: TExpected; actual: TActual }]
): void => undefined

/** What JSON can't restore in a field `f` of the type `T` */
type InField<T> = UnrestoredFields<{ f: T }>

const accept = <T>(
  ..._matches: Equal<InField<T>, never> extends true ? [] : [InField<T>]
): void => undefined

enum Level {
  Low,
  High
}
enum Colour {
  Red = 'red'
}
declare const brand: unique symbol

interface Tree {
  name: string
  children: Tree[]
}
interface DatedTree {
  name: string
  children: DatedTree[]
  at?: Date
}
interface LinkedA {
  b?: LinkedB
}
interface LinkedB {
  a?: LinkedA
  when?: Date
}
type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

class Money {
  constructor(
    readonly amount: number,
    readonly currency: string
  ) {}
}
class MoneyWithMethod extends Money {
  format() {
    return `${this.amount} ${this.currency}`
  }
}
class WithPrivateField {
  id = ''
  private readonly at = new Date()
}
class ValidationError extends Error {
  field = ''
}
class Box<T> {
  constructor(readonly value: T) {}
}

// Every type links to two others, through a field and an array
interface N0 {
  a?: N1 | null
  b?: N4[]
  c?: N7
}
interface N1 {
  a?: N2 | null
  b?: N5[]
  c?: N8
}
interface N2 {
  a?: N3 | null
  b?: N6[]
  c?: N9
}
interface N3 {
  a?: N4 | null
  b?: N7[]
  c?: N0
}
interface N4 {
  a?: N5 | null
  b?: N8[]
  c?: N1
}
interface N5 {
  a?: N6 | null
  b?: N9[]
  c?: N2
}
interface N6 {
  a?: N7 | null
  b?: N0[]
  c?: N3
}
interface N7 {
  a?: N8 | null
  b?: N1[]
  c?: N4
}
interface N8 {
  a?: N9 | null
  b?: N2[]
  c?: N5
}
interface N9 {
  a?: N0 | null
  b?: N3[]
  c?: N6
}
interface WithDateBesideLinks {
  links: N0
  beside: { at: Date }
}

/**
 * These are checked by the compiler, which ts-jest runs, rather than when the test runs
 */
describe('UnrestoredFields', () => {
  it('should accept what JSON restores', () => {
    accept<string>()
    accept<number | undefined>()
    accept<boolean | null>()
    accept<'a' | 1 | true>()
    accept<`order-${string}`>()
    accept<Level | Colour>()
    accept<string & { __brand: 'Id' }>()
    accept<number & { readonly [brand]: true }>()
    accept<{ id: string } & { readonly [brand]: 'Id' }>()
    accept<readonly string[]>()
    accept<[string, ...number[]]>()
    accept<readonly [id: string, count?: number]>()
    accept<Record<string, number>>()
    accept<Partial<Record<Colour, number>>>()
    accept<{ [key: string]: unknown; id: string }>()
    accept<{ kind: 'a'; a: string } | { kind: 'b'; b: number }>()
    accept<Tree>()
    accept<Json>()
    accept<Money>()
    accept<Box<Money>>()
    check<UnrestoredFields<{ f?: string }>, never>()
    // They have fields of an Error, but not all of them
    accept<{ name: string; message: string }>()
    accept<{ name: string; message: string; stack?: string }>()
  })

  it('should accept types that say nothing about the value', () => {
    accept<any>()
    accept<unknown>()
    accept<object>()
    accept<{}>()
    accept<any[]>()
    accept<unknown[]>()
  })

  it('should name what JSON writes as something else', () => {
    check<InField<Date>, 'f (Date)'>()
    check<InField<Date | null>, 'f (Date)'>()
    check<InField<Date | string>, 'f (Date)'>()
    check<UnrestoredFields<{ f?: Date }>, 'f (Date)'>()
    check<InField<Map<string, string>>, 'f (Map)'>()
    check<InField<ReadonlySet<string>>, 'f (Set)'>()
    check<InField<bigint>, 'f (bigint)'>()
    check<InField<symbol>, 'f (symbol)'>()
    check<InField<Error>, 'f (Error)'>()
    check<InField<ValidationError>, 'f (Error)'>()
    check<InField<(() => void) | string>, 'f (function)'>()
    check<InField<Date & { __brand: 'Due' }>, 'f (Date)'>()
    check<InField<bigint & { __brand: 'Id' }>, 'f (bigint)'>()
  })

  it('should name class instances, whose methods and private members are lost', () => {
    check<InField<MoneyWithMethod>, 'f (class instance)'>()
    check<InField<WithPrivateField>, 'f (class instance)'>()
    check<InField<{ callback?: () => void }>, 'f (class instance)'>()
    check<InField<{ toJSON(): string }>, 'f (class instance)'>()
    check<InField<Uint8Array>, 'f (class instance)'>()
    check<InField<Buffer>, 'f (class instance)'>()
    check<InField<URL>, 'f (class instance)'>()
    check<InField<RegExp>, 'f (class instance)'>()
    check<InField<Promise<string>>, 'f (class instance)'>()
  })

  it('should give the path of a nested field', () => {
    check<InField<Date[]>, 'f[] (Date)'>()
    check<InField<readonly [string, Date]>, 'f[] (Date)'>()
    check<InField<Record<string, Date>>, 'f[key] (Date)'>()
    check<InField<{ [key: number]: bigint }>, 'f[key] (bigint)'>()
    check<InField<{ lines: { price: bigint }[] }>, 'f.lines[].price (bigint)'>()
    check<InField<Box<{ at: Date }>>, 'f.value.at (Date)'>()
    // JSON writes it as null
    check<InField<(string | undefined)[]>, 'f[] (undefined)'>()
    check<
      InField<{ kind: 'a'; a: string } | { kind: 'b'; b: Date }>,
      'f.b (Date)'
    >()
    // An `any` field doesn't hide the one beside it
    check<InField<{ a: any; at: Date }>, 'f.at (Date)'>()
    // The optional Date is the only difference between the two types
    check<
      InField<{ a: { id: string }; b: { id: string; at?: Date } }>,
      'f.b.at (Date)'
    >()
  })

  it('should follow types that refer to themselves or each other', () => {
    check<InField<DatedTree>, 'f.at (Date)'>()
    check<InField<LinkedA>, 'f.b.when (Date)'>()
  })

  it('should not tell apart only by assignability a type and the one it nests', () => {
    interface Inner {
      id: string
      next?: Inner
      at?: Date
    }
    check<InField<{ id: string; next?: Inner }>, 'f.next.at (Date)'>()
  })

  it('should look at each of many types that link to each other once', () => {
    accept<N0>()
    check<InField<WithDateBesideLinks>, 'f.beside.at (Date)'>()
  })

  it('should name the field itself when what it holds is more than five levels down', () => {
    type Nested<T> = { a: { b: { c: { d: { e: T } } } } }
    accept<Nested<{ at: string }>>()
    check<
      InField<Nested<{ at: Date }>>,
      "f (contains a field JSON can't restore)"
    >()
  })

  describe('when the type is a message or workflow state', () => {
    class Order extends Command {
      static NAME = 'order'
      $name = Order.NAME
      $version = 0
      constructor(readonly id: string) {
        super()
      }
      isLarge() {
        return this.id.length > 10
      }
    }

    it('should accept its methods, since its prototype is restored', () => {
      check<UnrestoredFields<Order>, never>()
    })

    it('should name each field of a definition', () => {
      const OrderPaid = defineEvent('paid')<{ at: Date; tags: Set<string> }>()
      check<
        UnrestoredFields<MessageOf<typeof OrderPaid>>,
        'at (Date)' | 'tags (Set)'
      >()
      expect(OrderPaid.NAME).toEqual('paid')
    })

    it('should start the paths of workflow state with "state"', () => {
      class OrderState extends WorkflowState {
        $name = 'order-state'
        due?: Date
      }
      check<UnrestoredFields<OrderState, 'state'>, 'state.due (Date)'>()
    })

    it('should reject a nested message, whose prototype is not restored', () => {
      class Envelope extends Command {
        static NAME = 'envelope'
        $name = Envelope.NAME
        $version = 0
        constructor(readonly order: Order) {
          super()
        }
      }
      check<UnrestoredFields<Envelope>, 'order (class instance)'>()
    })

    it('should reject a private member, whose type is hidden', () => {
      class WithPrivate extends Command {
        static NAME = 'private'
        $name = WithPrivate.NAME
        $version = 0
        private readonly at = new Date()
      }
      check<
        UnrestoredFields<WithPrivate>,
        'a private or protected member (its type is hidden)'
      >()
    })

    it('should accept a message with an index signature, which has every key', () => {
      check<UnrestoredFields<Record<string, string>>, never>()
      check<UnrestoredFields<{ id: string; [key: string]: unknown }>, never>()
      check<UnrestoredFields<Record<string, Date>>, '[key] (Date)'>()
    })

    it('should reject toJSON(), which replaces the fields', () => {
      class WithToJson extends Command {
        static NAME = 'to-json'
        $name = WithToJson.NAME
        $version = 0
        toJSON() {
          return {}
        }
      }
      check<UnrestoredFields<WithToJson>, 'toJSON() (replaces the fields)'>()
    })
  })
})
