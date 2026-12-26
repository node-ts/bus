import { resolveQueueUrl } from './queue-resolvers'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

/**
 * A queue read from a return address
 */
export interface QueueAddress {
  /**
   * The URL of the queue, `https://sqs.<region>.<suffix>/<account>/<queue>`. It's built from the region, account and
   * queue name in the address, and has none of its text otherwise.
   */
  queueUrl: string
  region: string
}

/**
 * The name of a standard queue. FIFO queues, which end in `.fifo`, need a `MessageGroupId` the transport doesn't send.
 */
const QUEUE_NAME = /^[A-Za-z0-9_-]{1,80}$/

/**
 * A URL with only a scheme, host, port and path. It's matched against the address as it was received, because
 * `new URL()` hides what an address really has in it: it drops tabs, and turns backslashes, full-width letters and
 * percent-encoding into the characters they stand for. No AWS host has an underscore, but the client's endpoint can,
 * such as a Compose service named `my_localstack`.
 */
const ADDRESS =
  /^(https?):\/\/([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?\/([A-Za-z0-9/_-]+)$/

/**
 * `<account>/<queue>`, or LocalStack's `queue/<region>/<account>/<queue>`. AWS account ids have 12 digits, but
 * emulators take shorter ones.
 */
const QUEUE_PATH =
  /^(?:queue\/([a-z0-9-]+)\/)?(\d{1,12})\/([A-Za-z0-9_-]{1,80})$/

/**
 * An AWS region, such as `us-east-1` or `us-gov-west-1`. Not every label is one: `sqs.s3.amazonaws.com` is the
 * address of an S3 bucket named `sqs`. The SDK refuses a region of more than 63 characters, the most a host label can
 * have, and reads `fips-us-east-1` as the FIPS endpoint of `us-east-1` rather than as a region.
 */
const REGION = /^(?=.{1,63}$)(?!fips-)[a-z]{2,4}(?:-[a-z]+){1,2}-\d{1,2}$/

/**
 * The region of a legacy queue URL whose host has none, `queue.amazonaws.com`
 */
const LEGACY_DEFAULT_REGION = 'us-east-1'

/**
 * The host LocalStack puts in queue URLs, whatever address its clients use
 */
const LOCALSTACK_HOST = 'localhost.localstack.cloud'

/**
 * The domains SQS is served from in each AWS partition. A new partition needs a row here; a new region doesn't.
 */
export const AWS_DOMAINS: readonly {
  suffix: string
  dualStackSuffix: string
}[] = [
  // aws and aws-us-gov
  { suffix: 'amazonaws.com', dualStackSuffix: 'api.aws' },
  // aws-cn
  {
    suffix: 'amazonaws.com.cn',
    dualStackSuffix: 'api.amazonwebservices.com.cn'
  },
  // aws-eusc
  { suffix: 'amazonaws.eu', dualStackSuffix: 'api.amazonwebservices.eu' },
  // aws-iso
  { suffix: 'c2s.ic.gov', dualStackSuffix: 'api.aws.ic.gov' },
  // aws-iso-b
  { suffix: 'sc2s.sgov.gov', dualStackSuffix: 'api.aws.scloud' },
  // aws-iso-e
  { suffix: 'cloud.adc-e.uk', dualStackSuffix: 'api.cloud-aws.adc-e.uk' },
  // aws-iso-f
  { suffix: 'csp.hci.ic.gov', dualStackSuffix: 'api.aws.hci.ic.gov' }
]

/**
 * What comes before the suffix in the hosts SQS is served from: the normal and FIPS hosts, the legacy hosts, and those
 * of VPC endpoints
 */
const AWS_HOST_PREFIXES = [
  /^sqs(?:-fips)?\.([a-z0-9-]+)$/,
  /^([a-z0-9-]+)\.queue$/,
  /^vpce-[a-z0-9-]+\.sqs(?:-fips)?\.([a-z0-9-]+)\.vpce$/
]
const DUAL_STACK_HOST_PREFIXES = [/^sqs(?:-fips)?\.([a-z0-9-]+)$/]
/**
 * What LocalStack puts before its own host in queue URLs
 */
const LOCALSTACK_HOST_PREFIXES = [
  /^sqs\.([a-z0-9-]+)$/,
  /^([a-z0-9-]+)\.queue$/
]

/**
 * Gets what comes before a domain in a host
 * @returns the prefix, without its trailing dot, or `undefined` if the host isn't below the domain
 */
const prefixOf = (host: string, domain: string): string | undefined =>
  host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : undefined

/**
 * Reads the region from a host prefix
 * @param prefix what comes before the domain in the host
 * @param patterns the forms the prefix can have, each capturing the region
 */
const regionOfPrefix = (
  prefix: string | undefined,
  patterns: RegExp[]
): string | undefined => {
  if (prefix === undefined) {
    return undefined
  }
  for (const pattern of patterns) {
    const match = pattern.exec(prefix)
    if (match) {
      return match[1]
    }
  }
  return undefined
}

/**
 * Reads the region, and the suffix of queue URLs in its partition, from a host SQS is served from
 * @returns `undefined` for any other host. The region hasn't been checked: it's any label that's where a region goes.
 */
const parseAwsHost = (
  host: string
): { region: string; suffix: string } | undefined => {
  for (const { suffix, dualStackSuffix } of AWS_DOMAINS) {
    const region =
      regionOfPrefix(prefixOf(host, suffix), AWS_HOST_PREFIXES) ??
      regionOfPrefix(prefixOf(host, dualStackSuffix), DUAL_STACK_HOST_PREFIXES)
    if (region) {
      return { region, suffix }
    }
  }
  return host === 'queue.amazonaws.com'
    ? { region: LEGACY_DEFAULT_REGION, suffix: 'amazonaws.com' }
    : undefined
}

/**
 * Reads the region from a queue URL host in one of the forms LocalStack uses below its own
 * @param host the host of the queue URL
 * @param baseHost the host of the endpoint, or LocalStack's own
 */
const regionBelowHost = (host: string, baseHost: string): string | undefined =>
  host === `queue.${baseHost}`
    ? LEGACY_DEFAULT_REGION
    : regionOfPrefix(prefixOf(host, baseHost), LOCALSTACK_HOST_PREFIXES)

/**
 * An address that's a URL, split into its scheme, host and port, and its path
 */
interface ParsedUrl {
  origin: URL
  /**
   * The path without its leading slash
   */
  path: string
}

/**
 * Splits up an address that's a URL
 * @returns `undefined` for anything that isn't a URL with only a scheme, host, port and path
 */
const parseUrl = (address: string): ParsedUrl | undefined => {
  const match = ADDRESS.exec(address)
  if (!match) {
    return undefined
  }
  const [, scheme, host, port = '', path] = match
  try {
    // Lower-cases the host, and drops the scheme's default port
    return { origin: new URL(`${scheme}://${host}${port}`), path }
  } catch {
    // Such as for port 99999
    return undefined
  }
}

/**
 * Reads the URL of a queue on AWS, and rebuilds it with the normal host of its region
 * @returns `undefined` if it's on another host or port, or isn't the URL of a standard queue
 */
const parseAwsQueueUrl = (
  { origin, path }: ParsedUrl,
  awsRegion: string | undefined
): QueueAddress | undefined => {
  const aws = parseAwsHost(origin.hostname)
  const [, pathRegion, accountId, queueName] = QUEUE_PATH.exec(path) ?? []
  if (!aws || !queueName || pathRegion || origin.port) {
    return undefined
  }
  const { region, suffix } = aws
  // The transport's own region is taken as it is, since emulators are used with regions such as `elasticmq`
  if (!REGION.test(region) && region !== awsRegion) {
    return undefined
  }
  return {
    queueUrl: `https://sqs.${region}.${suffix}/${accountId}/${queueName}`,
    region
  }
}

/**
 * Reads the URL of a queue on the endpoint the transport's client sends its requests to, such as LocalStack, and
 * rebuilds it as an AWS queue URL. That's the form the transport uses for its own queue, which LocalStack reads the
 * region from.
 * @returns `undefined` if it's on another host. The region hasn't been checked.
 */
const resolveEndpointQueueUrl = (
  { origin, path }: ParsedUrl,
  endpoint: URL,
  awsRegion: string | undefined
): string | undefined => {
  const [, pathRegion, awsAccountId, queueName] = QUEUE_PATH.exec(path) ?? []
  if (!queueName || origin.protocol !== endpoint.protocol) {
    return undefined
  }
  const baseHosts = [
    ...(origin.port === endpoint.port ? [endpoint.hostname] : []),
    // On any port, since LocalStack's own may be mapped to another
    ...(parseAwsHost(endpoint.hostname) ? [] : [LOCALSTACK_HOST])
  ]
  const hostRegion = baseHosts
    .map(baseHost => regionBelowHost(origin.hostname, baseHost))
    .find(region => region !== undefined)
  if (hostRegion ? pathRegion : !baseHosts.includes(origin.hostname)) {
    return undefined
  }
  return resolveQueueUrl(
    { awsAccountId, awsRegion: hostRegion ?? pathRegion ?? awsRegion },
    queueName
  )
}

/**
 * Reads a return address, which whoever sent the message being replied to chose, and builds the URL of its queue. The
 * sender only chooses a region, an account and a queue name: the scheme, host and port of the address are checked, but
 * never used.
 *
 * It accepts the name of a standard queue, which is looked up in the transport's own account and region, the URL of
 * one on any host SQS is served from in any AWS partition, and the URL of one on the client's endpoint. The URL it
 * returns is itself an address it accepts, and is returned unchanged.
 * @param address the return address
 * @param configuration the account and region of the transport
 * @param endpoint the endpoint the transport's client sends requests to instead of AWS, if it has one
 * @returns the queue, or `undefined` if the address isn't one of these
 */
export const parseQueueAddress = (
  address: string,
  {
    awsAccountId,
    awsRegion
  }: Pick<SqsTransportConfiguration, 'awsAccountId' | 'awsRegion'>,
  endpoint?: URL
): QueueAddress | undefined => {
  // It's read from the JSON body of a message, so it can be anything
  if (typeof address !== 'string') {
    return undefined
  }
  let queueUrl: string | undefined
  if (QUEUE_NAME.test(address)) {
    queueUrl = resolveQueueUrl({ awsAccountId, awsRegion }, address)
  } else {
    const url = parseUrl(address)
    queueUrl =
      url &&
      (parseAwsQueueUrl(url, awsRegion)?.queueUrl ??
        (endpoint && resolveEndpointQueueUrl(url, endpoint, awsRegion)))
  }
  // Whatever it was built from, it must be the URL of a queue on AWS. It isn't when the address needs a region or
  // account the transport doesn't have.
  const url = queueUrl === undefined ? undefined : parseUrl(queueUrl)
  const queueAddress = url && parseAwsQueueUrl(url, awsRegion)
  return queueAddress?.queueUrl === queueUrl ? queueAddress : undefined
}
