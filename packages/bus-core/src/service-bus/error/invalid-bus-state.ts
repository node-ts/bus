import { BusState } from '../bus-state'

/**
 * Thrown by `bus.start()` when the bus is already started or starting
 */
export class InvalidBusState extends Error {
  constructor(
    message: string,
    readonly actualState: BusState,
    readonly expectedState: BusState[]
  ) {
    super(message)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
