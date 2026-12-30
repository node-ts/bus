import { OutgoingMessage, OutgoingMessageRefusalError } from '@node-ts/bus-core'

/**
 * A document of the outgoing messages collection. The message, attributes and headers are stored with their keys
 * encoded, like workflow state.
 */
export interface OutgoingMessageDocument {
  _id: string
  kind: OutgoingMessage['kind']
  /**
   * Where a reply is sent. Other messages have none.
   */
  destination?: string
  message: object
  attributes: object
  headers: object
  dueAt: Date
  /**
   * When the message can next be claimed: its due time, or the end of its lease once it's been claimed. Claims
   * only read the `kind` and this field, which are indexed, so leased messages don't slow them down as they pile up.
   */
  availableAt: Date
  attempts: number
  /**
   * How often the transport refused the message, and why. It's missing until it does.
   */
  failure?: {
    refusals: number
    error: OutgoingMessageRefusalError
    refusedAt: Date
    /**
     * When the message was parked, if it is
     */
    parkedAt?: Date
  }
}
