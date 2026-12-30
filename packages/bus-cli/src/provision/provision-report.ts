/**
 * The JSON `bus provision --json` prints. Fields are only added to it, never renamed or removed, unless
 * `formatVersion` changes.
 */
export interface ProvisionReport {
  /**
   * The version of this format
   */
  formatVersion: 1

  /**
   * Whether it was a dry run, so nothing was created
   */
  dryRun: boolean

  /**
   * What each transport or persistence of the bus that provisions anything provisioned, in the order they ran
   */
  adapters: ProvisionReportAdapter[]

  /**
   * The messages that the bus' code sends, but that it wasn't told about, so they have no topic or exchange. It's left out
   * when that couldn't be checked, such as without the TypeScript source, and always empty on a transport that needs no
   * topic for each message.
   */
  unknownSentMessages?: ProvisionReportSentMessage[]
}

/**
 * A message that the bus' code sends
 */
export interface ProvisionReportSentMessage {
  /**
   * The message's `$name`
   */
  name: string

  /**
   * Where it's sent, each as `<file>:<line>`
   * @example ['src/reserve-room-handler.ts:14']
   */
  sentAt: string[]
}

/**
 * What one transport or persistence provisioned
 */
export interface ProvisionReportAdapter {
  /**
   * The class name of the adapter
   * @example SqsTransport
   */
  adapter: string

  /**
   * Every resource the adapter makes sure exists, including those that already did
   */
  resources: ProvisionReportResource[]

  /**
   * The least the adapter needs at runtime. Only included with `--permissions`.
   */
  runtimePermissions?: {
    /**
     * What `document` is: `iam-policy` (an IAM policy document), `rabbitmq-permissions` (`configure`, `write` and
     * `read` regular expressions for the vhost), `sql` (a list of grant statements) or `mongodb-privileges` (the
     * privileges of a role)
     */
    format: string
    document: unknown
  }
}

/**
 * One resource an adapter makes sure exists
 */
export interface ProvisionReportResource {
  /**
   * The kind of resource, such as `sns-topic`, `sqs-queue`, `rabbitmq-exchange` or `postgres-table`
   */
  type: string

  /**
   * Its name or identifier, such as its ARN
   */
  name: string

  /**
   * The settings it's created with
   */
  properties?: { [property: string]: unknown }
}
