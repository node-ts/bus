/**
 * Thrown by `NatsTransport` when it connects to a server that lacks what it needs, such as scheduled messages
 */
export class NatsServerTooOld extends Error {
  readonly help: string

  /**
   * @param version the version of the server
   * @param oldestVersion the oldest one that works
   */
  constructor(
    readonly version: string,
    readonly oldestVersion: string
  ) {
    super(
      `NatsTransport needs NATS ${oldestVersion} or later, but the server runs ${version}`
    )
    this.help = `Upgrade every NATS server to ${oldestVersion} or later. It holds back retries with scheduled messages, which 2.12 added, and earlier 2.12 releases could lose changes to subscriptions in a cluster.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
