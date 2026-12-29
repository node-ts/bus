import {
  defineCommand,
  defineEvent,
  MessageOf,
  StandardSchema
} from '@node-ts/bus-messages'

/**
 * A schema that accepts anything. The generator only reads its types.
 */
const schema = <TInput, TOutput>(): StandardSchema<TInput, TOutput> => ({
  '~standard': {
    version: 1,
    vendor: 'fixture',
    validate: value => ({ value: value as TOutput })
  }
})

/**
 * Its input is a union that can't be told apart, and its output has a Date
 */
export const PayOrder =
  defineCommand('fixture/pay-order')(
    schema<
      { paid: { at: string; by: string } | { at: string; card: number } },
      { paid: { at: Date } }
    >()
  )
export type PayOrder = MessageOf<typeof PayOrder>
// Another name for the same message
export type PayOrderCommand = MessageOf<typeof PayOrder>

const OrderPaid =
  defineEvent('fixture/order-paid')(schema<{ at: unknown }, { at: Date }>())
/** Its definition isn't exported */
export type OrderPaidEvent = MessageOf<typeof OrderPaid>
export const orderPaidName = OrderPaid.NAME

/**
 * A message without a schema that has the fields of one with a schema, which isn't applied for it
 */
export const ArchiveOrder = defineCommand('fixture/archive-order')<{
  order: PayOrder
}>()

/** Read after `OrderPaidEvent` */
export interface OrderAudited {
  $name: 'fixture/order-audited'
  $version: number
  paid: OrderPaidEvent
}
