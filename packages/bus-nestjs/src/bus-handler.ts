import { BUS_HANDLER_METADATA } from './bus-discovery-metadata'
import { BusRegistrationOptions } from './bus-registration-options'
import {
  HandlerClass,
  NeedsGeneratedTypes,
  UnrestoredByClass
} from './needs-generated-types'

/**
 * Registers a class handler that's a Nest provider with a bus, which resolves it from Nest's container for each
 * message it handles. Only classes that implement `Handler` can be decorated. The class must still be in a module's
 * `providers`. Function handlers are registered with `BusModule.forFeature()` instead.
 *
 * A message with a field that JSON can't restore, such as a `Date`, doesn't compile unless `generatedTypes` is set.
 * @param options which bus to register it with, and whether that bus is given generated message types
 * @example
 * ```ts
 * @BusHandler()
 * @Injectable()
 * export class ChargeCreditCardHandler implements Handler<ChargeCreditCard> {
 *   constructor(private readonly gateway: PaymentGateway) {}
 *
 *   get messageType() {
 *     return ChargeCreditCard
 *   }
 *
 *   async handle(command: ChargeCreditCard) {
 *     await this.gateway.charge(command.creditCardToken, command.amount)
 *   }
 * }
 * ```
 */
export function BusHandler(
  options?: BusRegistrationOptions & { generatedTypes?: false | undefined }
): <THandler extends HandlerClass>(
  target: THandler & NeedsGeneratedTypes<UnrestoredByClass<THandler>>
) => void
export function BusHandler(
  options: BusRegistrationOptions & { generatedTypes: true }
): <THandler extends HandlerClass>(target: THandler) => void
export function BusHandler(options?: BusRegistrationOptions) {
  return (target: HandlerClass): void => {
    BUS_HANDLER_METADATA(options)(target)
  }
}
