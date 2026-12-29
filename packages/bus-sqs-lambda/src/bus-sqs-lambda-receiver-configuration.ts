/**
 * Configuration options for the BusSqsLambdaReceiver
 */
export interface BusSqsLambdaReceiverConfiguration {
  /**
   * When true, `bus.receive()` resolves with an `SQSBatchResponse` listing the records that failed, rather than
   * rejecting, so that Lambda deletes the others and the invocation succeeds. When false, a failed record fails the
   * invocation, and the records that were handled are deleted through the bus' transport first.
   *
   * To use it, the Lambda's SQS event source mapping must have `ReportBatchItemFailures` enabled in its
   * `FunctionResponseTypes`, otherwise Lambda ignores the response and deletes the failed records along with the
   * successful ones.
   *
   * @default false
   */
  reportBatchItemFailures?: boolean | undefined
}
