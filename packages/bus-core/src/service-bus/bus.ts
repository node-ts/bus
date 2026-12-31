import { BusConfiguration } from './bus-configuration'

/**
 * The service bus of an application. Configure it with `Bus.configure()`, then build, initialize and start it, to handle
 * the messages of this service and send others.
 * @see https://node-ts.github.io/bus/getting-started/installation
 * @example
 * const bus = Bus.configure().withHandler(placeOrderHandler).build()
 * await bus.initialize()
 * await bus.start()
 * await bus.send(PlaceOrder({ orderId: 'order-1' }))
 */
export class Bus {
  private constructor() {}

  /**
   * Configures the Bus prior to use
   */
  static configure(): BusConfiguration {
    return new BusConfiguration()
  }
}
