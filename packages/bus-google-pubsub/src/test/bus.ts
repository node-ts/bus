import { Bus, BusConfiguration, Logger } from '@node-ts/bus-core'
import { Mock } from 'typemoq'
import { GooglePubSubTransport } from '../google-pubsub-transport'

/**
 * Configures a bus that logs nothing, unless it's given a logger
 */
export const configureBus = (
  transport: GooglePubSubTransport,
  logger: Logger = Mock.ofType<Logger>().object
): BusConfiguration =>
  Bus.configure()
    .withTransport(transport)
    .withLogger(() => logger)
