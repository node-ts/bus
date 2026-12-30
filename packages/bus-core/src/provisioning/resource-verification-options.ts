/**
 * What `initialize()` checks exists, on top of what the bus receives through and stores in
 */
export interface ResourceVerificationOptions {
  /**
   * Whether to also check the topic or exchange of every message the bus says it sends: those it lists with
   * `withSentMessages()`, has message types for or handles. It works on a send-only bus too. It only matters on a
   * transport with a topic or exchange for each message, such as SQS, RabbitMQ and Azure Service Bus. On SQS, the service
   * then needs the `sns:GetTopicAttributes` permission, which the policy that `bus provision --permissions` prints
   * includes.
   * @default false
   */
  sentMessages?: boolean | undefined
}
