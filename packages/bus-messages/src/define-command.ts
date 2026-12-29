import { DefineMessage, defineMessage } from './define-message'
import { DefineMessageOptions } from './define-message-options'

/**
 * Declares a command, an instruction sent to one handler, without writing a class. The definition
 * creates commands from their fields, and is used anywhere a message class is: `handlerFor`,
 * `startedBy` and `when`. The commands it creates are plain objects, with `$name` and `$version`
 * added.
 *
 * The name comes first and the fields second, so the name's literal type is inferred. If
 * the fields have Dates, Maps, Sets, bigints or classes, run `bus generate-message-types` (in
 * `@node-ts/bus-cli`) to have them restored when the command is received. Other fields need nothing.
 *
 * Pass a schema of a library such as Zod, Valibot or ArkType instead of a type to have the command checked when
 * it's created and received. Then it's created and sent as the schema's input, handlers get the output, and it needs no
 * generated message types.
 * @param name the `$name` of the command, which routes it, so make it unique
 * @param options the `$version` of the command's contract
 * @returns a function that takes the type of the command's fields as its type argument, or a schema of them, and
 * returns the definition
 * @throws MessageSchemaNotRecognized if a schema is passed as the options
 * @example
 * export const PlaceOrder = defineCommand('@my-org/orders/place-order')<{
 *   orderId: string
 *   placedAt: Date
 * }>()
 * export type PlaceOrder = MessageOf<typeof PlaceOrder>
 *
 * await bus.send(PlaceOrder({ orderId: '1', placedAt: new Date() }))
 * handlerFor(PlaceOrder, async placeOrder => placeOrder.placedAt.getTime())
 * @example
 * export const PlaceOrder = defineCommand('@my-org/orders/place-order')(
 *   z.object({
 *     orderId: z.string(),
 *     placedAt: z.iso.datetime().transform(text => new Date(text))
 *   })
 * )
 * await bus.send(PlaceOrder({ orderId: '1', placedAt: '2026-01-01T00:00:00Z' }))
 * handlerFor(PlaceOrder, async placeOrder => placeOrder.placedAt.getTime())
 */
export const defineCommand = <TName extends string>(
  name: TName,
  options?: DefineMessageOptions
): DefineMessage<TName> => defineMessage(name, options)
