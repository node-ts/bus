/**
 * Why a message's lease ended while it was being handled
 */
export enum MessageLeaseEndReason {
  /**
   * It was renewed for as long as `withMaxLeaseRenewal()` allows
   */
  MaximumReached = 'maximum-reached',

  /**
   * No attempt to renew it succeeded in time
   */
  NotRenewed = 'not-renewed',

  /**
   * The transport found that this process no longer holds the message
   */
  TakenOver = 'taken-over'
}

const DESCRIPTIONS: Record<MessageLeaseEndReason, string> = {
  [MessageLeaseEndReason.MaximumReached]:
    'is about to end, and is not renewed any more',
  [MessageLeaseEndReason.NotRenewed]: 'ended, because it could not be renewed',
  [MessageLeaseEndReason.TakenOver]:
    'ended before it was renewed, so another receiver may have the message'
}

const HELP: Record<MessageLeaseEndReason, string> = {
  [MessageLeaseEndReason.MaximumReached]:
    'Raise withMaxLeaseRenewal() above how long the handler takes, or split its work into several messages.',
  [MessageLeaseEndReason.NotRenewed]:
    "Check that the broker can be reached, and that a pool shared with the transport has more connections than the bus' concurrency.",
  [MessageLeaseEndReason.TakenOver]:
    'Something may have blocked the event loop, such as long synchronous work, which belongs in a worker thread. The process may also have been suspended.'
}

/**
 * The `reason` of `ctx.signal` when the message is, or is about to be, delivered again while it's still being handled
 */
export class MessageLeaseEnded extends Error {
  readonly help: string

  /**
   * @param why what ended the lease
   * @param messageName the `$name` of the message
   * @param messageId the `messageId` of the message
   */
  constructor(
    readonly why: MessageLeaseEndReason,
    readonly messageName: string | undefined,
    readonly messageId: string | undefined
  ) {
    super(
      `The lease of message ${messageName ?? 'of an unknown type'} (${messageId ?? 'no id'}) ${DESCRIPTIONS[why]}`
    )
    this.help = HELP[why]

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
