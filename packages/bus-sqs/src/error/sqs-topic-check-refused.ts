/**
 * Thrown by `bus.initialize()`, when the bus is configured with `withResourceVerification({ sentMessages: true })`, if SNS
 * doesn't allow the service to check a topic. SNS doesn't say then whether the topic exists.
 */
export class SqsTopicCheckRefused extends Error {
  readonly help: string

  /**
   * @param topicArns the topics that SNS didn't allow the service to check
   * @param missingTopicArns the topics that were checked and don't exist
   * @param options the error of SNS, as the `cause`
   */
  constructor(
    readonly topicArns: string[],
    readonly missingTopicArns: string[],
    options?: ErrorOptions
  ) {
    super(
      `SNS doesn't allow the service to check that ${topicArns.length === 1 ? 'this topic exists' : `these ${topicArns.length} topics exist`}: ${topicArns.join(', ')}${missingTopicArns.length ? `. ${missingTopicArns.length === 1 ? "This topic doesn't" : `These ${missingTopicArns.length} topics don't`} exist: ${missingTopicArns.join(', ')}` : ''}`,
      options
    )
    this.help = `SNS can say the same when a topic isn't provisioned and the service's policy doesn't cover it. Run \`bus provision <module>\` from @node-ts/bus-cli with deploy credentials, and give the service the policy that --permissions prints, which has sns:GetTopicAttributes on each topic. To start without this check, remove sentMessages from withResourceVerification().`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
