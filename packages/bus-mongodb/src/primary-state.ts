import { ConnectionHealth } from '@node-ts/bus-core'
import { MongoClient, TopologyDescriptionChangedEvent } from 'mongodb'

/**
 * Whether the driver knows a server that can be written to. It checks each one every 10 seconds, whether or not the bus
 * makes any queries, and says when what it knows changes.
 */
export class PrimaryState {
  private isKnown = false
  private lost: { since: Date; code: string | undefined } | undefined

  /**
   * @param client the client, which may have connected already
   */
  constructor(client: Pick<MongoClient, 'on'>) {
    client.on('topologyDescriptionChanged', event => this.changed(event))
  }

  get health(): ConnectionHealth {
    if (this.lost) {
      return {
        status: 'down',
        ...this.lost,
        reason: 'No MongoDB server can be written to'
      }
    }
    return { status: this.isKnown ? 'up' : 'unknown' }
  }

  private changed({
    previousDescription,
    newDescription
  }: TopologyDescriptionChangedEvent): void {
    if (hasWritableServer(newDescription)) {
      this.isKnown = true
      this.lost = undefined
      return
    }
    // Until it has found one, it's still connecting
    if (this.lost || this.isKnown || hasWritableServer(previousDescription)) {
      this.lost = {
        since: this.lost?.since ?? new Date(),
        code: errorCodeOf(newDescription) ?? this.lost?.code
      }
    }
  }
}

type TopologyDescription = TopologyDescriptionChangedEvent['newDescription']

const serversOf = (description: TopologyDescription) => [
  ...description.servers.values()
]

const hasWritableServer = (description: TopologyDescription): boolean =>
  serversOf(description).some(({ isWritable }) => isWritable)

/**
 * The code of the error a server couldn't be reached with, or else its name. The driver wraps the error of Node.js.
 */
const errorCodeOf = (description: TopologyDescription): string | undefined => {
  const error = serversOf(description).find(server => server.error)?.error
  const { code } = (error?.cause ?? {}) as { code?: unknown }
  return typeof code === 'string' ? code : error?.name
}
