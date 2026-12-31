/**
 * Thrown when a `GooglePubSubTransport` is created with a setting that Pub/Sub refuses
 */
export class GooglePubSubSettingInvalid extends Error {
  /**
   * @param setting the name of the setting in `GooglePubSubTransportConfiguration`
   * @param value what it was set to
   * @param minimum the least it can be
   * @param maximum the most it can be
   */
  constructor(
    readonly setting: string,
    readonly value: number,
    readonly minimum: number,
    readonly maximum: number
  ) {
    super(
      `${setting} of GooglePubSubTransport is ${value}, and has to be a whole number of seconds from ${minimum} to ${maximum}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
