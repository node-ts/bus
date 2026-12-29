import { StandardSchema } from '@node-ts/bus-messages'
import { type } from 'arktype'
import * as v from 'valibot'
import { z } from 'zod'

interface OrderFields {
  orderId: string
  quantity: number
  kind: 'card' | 'cash'
  /** Doubled by the schema, so applying it twice shows */
  doubled: number
  counts: Record<string, number>
}

/** An order as it's sent */
export interface OrderInput extends OrderFields {
  placedAt: string
}

/** An order as its handlers get it */
export interface OrderOutput extends OrderFields {
  placedAt: Date
}

const toDate = (text: string) => new Date(text)
const double = (value: number) => value * 2
const toBigInt = (text: string) => BigInt(text)

/**
 * The same schemas in each library that's tested
 */
export const SCHEMA_LIBRARIES: {
  library: string
  order: StandardSchema<OrderInput, OrderOutput>
  /** Rejects unknown keys */
  strict: StandardSchema<{ orderId: string }>
  /** Has a transform that throws, with the value in its error, when `amount` isn't a number */
  throwing: StandardSchema<{ amount: string }, { amount: bigint }>
  /** Has an async check of `id`, or an async transform where the library's checks must be synchronous */
  rejecting: (
    check: () => Promise<boolean>
  ) => StandardSchema<{ id: string }, object>
}[] = [
  {
    library: 'Zod',
    order: z.object({
      orderId: z.string(),
      quantity: z.number(),
      kind: z.enum(['card', 'cash']),
      doubled: z.number().transform(double),
      counts: z.record(z.string(), z.number()),
      placedAt: z.iso.datetime().transform(toDate)
    }),
    strict: z.strictObject({ orderId: z.string() }),
    throwing: z.object({ amount: z.string().transform(toBigInt) }),
    rejecting: check => z.object({ id: z.string().refine(check) })
  },
  {
    library: 'Valibot',
    order: v.object({
      orderId: v.string(),
      quantity: v.number(),
      kind: v.picklist(['card', 'cash']),
      doubled: v.pipe(v.number(), v.transform(double)),
      counts: v.record(v.string(), v.number()),
      placedAt: v.pipe(v.string(), v.isoTimestamp(), v.transform(toDate))
    }),
    strict: v.strictObject({ orderId: v.string() }),
    throwing: v.object({ amount: v.pipe(v.string(), v.transform(toBigInt)) }),
    rejecting: check => v.object({ id: v.pipe(v.string(), v.transform(check)) })
  },
  {
    library: 'ArkType',
    order: type({
      orderId: 'string',
      quantity: 'number',
      kind: "'card' | 'cash'",
      doubled: type('number').pipe(double),
      counts: 'Record<string, number>',
      placedAt: 'string.date.iso.parse'
    }),
    strict: type({ '+': 'reject', orderId: 'string' }),
    throwing: type({ amount: type('string').pipe(toBigInt) }),
    rejecting: check => type({ id: type('string').pipe(check) })
  }
]
