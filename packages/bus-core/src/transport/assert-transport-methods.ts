import { TransportMethodsMissing } from './error'
import { Transport } from './transport'

/**
 * Methods that a transport could leave out before 2.5, so one that was compiled against an older version may lack them
 */
const REQUIRED_SINCE_2_5 = [
  'sendToAddress',
  'assertSendable'
] as const satisfies (keyof Transport)[]

/**
 * Checks that a transport has the methods that every transport must have, which the compiler only does for one that's
 * compiled against this version
 * @param transport the transport the bus is built with
 * @throws TransportMethodsMissing if it lacks any
 */
export const assertTransportMethods = (transport: Transport): void => {
  const missing = REQUIRED_SINCE_2_5.filter(
    name => typeof transport[name] !== 'function'
  )
  if (missing.length) {
    throw new TransportMethodsMissing(transport.constructor.name, missing)
  }
}
