import { DefineMessage, defineMessage } from './define-message'
import { DefineMessageOptions } from './define-message-options'

/**
 * Declares an event, something that happened that is published to every subscriber, without writing
 * a class. The definition creates events from their fields, and is used anywhere a message class is:
 * `handlerFor`, `startedBy` and `when`. The events it creates are plain objects, with `$name` and
 * `$version` added.
 *
 * The name comes first and the fields second, so the name's literal type is inferred. If
 * the fields have Dates, Maps, Sets, bigints or classes, run `bus generate-message-types` (in
 * `@node-ts/bus-cli`) to have them restored when the event is received. Other fields need nothing.
 *
 * Pass a schema of a library such as Zod, Valibot or ArkType instead of a type to have the event checked when
 * it's created and received. Then it's created and sent as the schema's input, handlers get the output, and it needs no
 * generated message types.
 * @param name the `$name` of the event, which routes it, so make it unique
 * @param options the `$version` of the event's contract
 * @returns a function that takes the type of the event's fields as its type argument, or a schema of them, and
 * returns the definition
 * @throws MessageSchemaNotRecognized if a schema is passed as the options
 * @example
 * export const OrderPlaced = defineEvent('@my-org/orders/order-placed')<{
 *   orderId: string
 *   placedAt: Date
 * }>()
 * export type OrderPlaced = MessageOf<typeof OrderPlaced>
 *
 * await bus.publish(OrderPlaced({ orderId: '1', placedAt: new Date() }))
 * handlerFor(OrderPlaced, async orderPlaced => orderPlaced.placedAt.getTime())
 * @example
 * export const OrderPlaced = defineEvent('@my-org/orders/order-placed')(
 *   z.object({
 *     orderId: z.string(),
 *     placedAt: z.iso.datetime().transform(text => new Date(text))
 *   })
 * )
 * await bus.publish(OrderPlaced({ orderId: '1', placedAt: '2026-01-01T00:00:00Z' }))
 * handlerFor(OrderPlaced, async orderPlaced => orderPlaced.placedAt.getTime())
 */
export const defineEvent = <TName extends string>(
  name: TName,
  options?: DefineMessageOptions
): DefineMessage<TName> => defineMessage(name, options)
