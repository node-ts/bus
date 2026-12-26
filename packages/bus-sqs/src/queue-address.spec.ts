import { SQSClient } from '@aws-sdk/client-sqs'
import { AWS_DOMAINS, parseQueueAddress } from './queue-address'

const PATH = '/123456789012/orders'
const configuration = {
  awsAccountId: '111122223333',
  awsRegion: 'us-west-2'
}
const elasticmq = { ...configuration, awsRegion: 'elasticmq' }
const localhost = 'http://localhost:4566'
const underscored = 'http://my_localstack:4566'

/**
 * A made-up region of a given length. The AWS SDK takes regions of up to 63 characters.
 */
const regionOfLength = (length: number) => `us-${'a'.repeat(length - 5)}-1`

/**
 * A region of each partition
 */
const PARTITION_REGIONS = [
  'us-east-1',
  'us-gov-west-1',
  'cn-north-1',
  'eusc-de-east-1',
  'us-iso-east-1',
  'us-isob-east-1',
  'eu-isoe-west-1',
  'us-isof-south-1'
]

const parse = (
  address: string,
  endpoint?: string,
  { awsAccountId, awsRegion }: Partial<typeof configuration> = configuration
) =>
  parseQueueAddress(
    address,
    { awsAccountId, awsRegion },
    endpoint === undefined ? undefined : new URL(endpoint)
  )

describe('parseQueueAddress', () => {
  describe('when given the address of a queue', () => {
    const longestName = 'q'.repeat(80)
    const usEast1 = `https://sqs.us-east-1.amazonaws.com${PATH}`
    const usWest2 = `https://sqs.us-west-2.amazonaws.com${PATH}`
    const euWest1 = `https://sqs.eu-west-1.amazonaws.com${PATH}`

    describe.each<
      [
        address: string,
        endpoint: string | undefined,
        queueUrl: string,
        config?: typeof configuration
      ]
    >([
      // Queue names
      [
        'orders',
        undefined,
        'https://sqs.us-west-2.amazonaws.com/111122223333/orders'
      ],
      [
        longestName,
        undefined,
        `https://sqs.us-west-2.amazonaws.com/111122223333/${longestName}`
      ],
      // AWS hosts
      [usEast1, undefined, usEast1],
      [`https://sqs.us-east-1.amazonaws.com:443${PATH}`, undefined, usEast1],
      [`http://sqs.us-east-1.amazonaws.com${PATH}`, undefined, usEast1],
      [`http://sqs.us-east-1.amazonaws.com:80${PATH}`, undefined, usEast1],
      [`https://SQS.US-EAST-1.AmazonAWS.com${PATH}`, undefined, usEast1],
      [`https://sqs-fips.us-east-1.amazonaws.com${PATH}`, undefined, usEast1],
      [`https://sqs.us-east-1.api.aws${PATH}`, undefined, usEast1],
      [`https://sqs-fips.us-east-1.api.aws${PATH}`, undefined, usEast1],
      [`https://us-east-1.queue.amazonaws.com${PATH}`, undefined, usEast1],
      [`https://queue.amazonaws.com${PATH}`, undefined, usEast1],
      [
        `https://vpce-0a1b-c2d3.sqs.us-east-1.vpce.amazonaws.com${PATH}`,
        undefined,
        usEast1
      ],
      [
        `https://vpce-0a1b-c2d3-us-east-1a.sqs.us-east-1.vpce.amazonaws.com${PATH}`,
        undefined,
        usEast1
      ],
      [
        `https://vpce-0a1b-c2d3.sqs-fips.us-east-1.vpce.amazonaws.com${PATH}`,
        undefined,
        usEast1
      ],
      // What the bus stamps in China, since it always writes amazonaws.com
      [
        `https://sqs.cn-north-1.amazonaws.com${PATH}`,
        undefined,
        `https://sqs.cn-north-1.amazonaws.com${PATH}`
      ],
      // The configured endpoint
      [`http://localhost:4566${PATH}`, localhost, usWest2],
      [`http://LOCALHOST:4566${PATH}`, localhost, usWest2],
      [`http://sqs.eu-west-1.localhost:4566${PATH}`, localhost, euWest1],
      [`http://localhost:4566/queue/eu-west-1${PATH}`, localhost, euWest1],
      [`http://[::1]:4566${PATH}`, 'http://[::1]:4566', usWest2],
      // A host name with an underscore, which a Compose service can have
      [`${underscored}${PATH}`, underscored, usWest2],
      [`http://sqs.eu-west-1.my_localstack:4566${PATH}`, underscored, euWest1],
      [
        `https://sqs.internal.example${PATH}`,
        'https://sqs.internal.example',
        usWest2
      ],
      // LocalStack's own host, on whatever port it's mapped to
      [
        `http://sqs.eu-west-1.localhost.localstack.cloud:4566${PATH}`,
        localhost,
        euWest1
      ],
      [
        `http://sqs.eu-west-1.localhost.localstack.cloud:4566${PATH}`,
        'http://localstack:14566',
        euWest1
      ],
      [
        `http://eu-west-1.queue.localhost.localstack.cloud:4566${PATH}`,
        localhost,
        euWest1
      ],
      [
        `http://queue.localhost.localstack.cloud:4566${PATH}`,
        localhost,
        usEast1
      ],
      [
        `http://localhost.localstack.cloud:4566/queue/eu-west-1${PATH}`,
        localhost,
        euWest1
      ],
      // An endpoint whose own host names a region
      [
        `http://sqs.eu-west-1.localhost.localstack.cloud:4566${PATH}`,
        'http://sqs.eu-west-1.localhost.localstack.cloud:4566',
        euWest1
      ],
      // A region that only an emulator has
      [
        `https://sqs.elasticmq.amazonaws.com${PATH}`,
        undefined,
        `https://sqs.elasticmq.amazonaws.com${PATH}`,
        elasticmq
      ],
      [
        `https://sqs.elasticmq.amazonaws.com${PATH}`,
        localhost,
        `https://sqs.elasticmq.amazonaws.com${PATH}`,
        elasticmq
      ],
      [
        `http://sqs.elasticmq.localhost:4566${PATH}`,
        localhost,
        `https://sqs.elasticmq.amazonaws.com${PATH}`,
        elasticmq
      ]
    ])('%s, with the endpoint %s', (address, endpoint, queueUrl, config) => {
      it(`should rebuild it as ${queueUrl}`, () => {
        const region = new URL(queueUrl).hostname.split('.')[1]
        expect(parse(address, endpoint, config)).toEqual({ queueUrl, region })
      })

      it('should resolve the rebuilt url to itself, with or without the endpoint', () => {
        expect(parse(queueUrl, endpoint, config)?.queueUrl).toEqual(queueUrl)
        expect(parse(queueUrl, undefined, config)?.queueUrl).toEqual(queueUrl)
      })
    })
  })

  describe('when given a queue url on each host the AWS SDK sends SQS requests to', () => {
    const { endpointProvider } = new SQSClient({ region: 'us-east-1' }).config
    const sdkHost = (region: string, fips: boolean, dualStack: boolean) =>
      endpointProvider({
        Region: region,
        UseFIPS: fips,
        UseDualStack: dualStack
      }).url.hostname

    it.each(
      PARTITION_REGIONS.flatMap(region =>
        [
          [false, false],
          [true, false],
          [false, true],
          [true, true]
        ].map(([fips, dualStack]) => [
          sdkHost(region, fips, dualStack),
          region,
          sdkHost(region, false, false)
        ])
      )
    )('should rebuild %s in %s on %s', (host, region, normalHost) => {
      expect(parse(`https://${host}${PATH}`)).toEqual({
        queueUrl: `https://${normalHost}${PATH}`,
        region
      })
    })

    it('should use every suffix in the table', () => {
      const hosts = PARTITION_REGIONS.flatMap(region => [
        sdkHost(region, false, false).replace(`sqs.${region}.`, ''),
        sdkHost(region, false, true).replace(`sqs.${region}.`, '')
      ])
      expect([...new Set(hosts)].sort()).toEqual(
        AWS_DOMAINS.flatMap(d => [d.suffix, d.dualStackSuffix]).sort()
      )
    })
  })

  describe('when given a queue url whose region is as long as the AWS SDK takes', () => {
    const sdkRegion = async (region: string) =>
      new SQSClient({ region }).config.region()

    it('should accept it, and reject one the SDK refuses', async () => {
      const longest = regionOfLength(63)
      await expect(sdkRegion(longest)).resolves.toEqual(longest)
      expect(parse(`https://sqs.${longest}.amazonaws.com${PATH}`)).toEqual({
        queueUrl: `https://sqs.${longest}.amazonaws.com${PATH}`,
        region: longest
      })

      const tooLong = regionOfLength(64)
      await expect(sdkRegion(tooLong)).rejects.toThrow('Region not accepted')
      expect(
        parse(`https://sqs.${tooLong}.amazonaws.com${PATH}`)
      ).toBeUndefined()
    })

    it.each([64, 700_000])(
      'should reject a region of %d characters wherever it is in the address',
      length => {
        const region = regionOfLength(length)
        const addresses = [
          `https://sqs.${region}.amazonaws.com${PATH}`,
          `https://sqs.${region}.api.aws${PATH}`,
          `https://${region}.queue.amazonaws.com${PATH}`,
          `https://vpce-1.sqs.${region}.vpce.amazonaws.com${PATH}`,
          `http://sqs.${region}.localhost:4566${PATH}`,
          `http://localhost:4566/queue/${region}${PATH}`
        ]
        // Not compared as text, which would print the addresses
        expect(
          addresses.filter(address => parse(address, localhost)).length
        ).toEqual(0)
      }
    )
  })

  describe('when given an address that is not of a queue', () => {
    const awsUrl = `https://sqs.us-east-1.amazonaws.com${PATH}`
    const onHost = (host: string) => `https://${host}${PATH}`
    const onPath = (path: string) =>
      `https://sqs.us-east-1.amazonaws.com${path}`

    it.each([
      // Not a name or URL
      '',
      ' ',
      'my queue',
      'örders',
      'orders\n',
      'orders/../x',
      'q'.repeat(81),
      'orders.fifo',
      'arn:aws:sqs:us-east-1:123456789012:orders',
      'javascript:alert(1)',
      `//sqs.us-east-1.amazonaws.com${PATH}`,
      `ftp://sqs.us-east-1.amazonaws.com${PATH}`,
      // Other hosts
      onHost('internal.example'),
      `http://169.254.169.254${PATH}`,
      `http://localhost:4566${PATH}`,
      `http://sqs.us-east-1.localhost.localstack.cloud:4566${PATH}`,
      // Lookalikes
      onHost('sqs.us-east-1.amazonaws.com.internal.example'),
      onHost('sqs.us-east-1.amazonaws.com.cn.example'),
      onHost('sqs-us-east-1.amazonaws.com'),
      onHost('sqs.us-east-1.amazonaws.co'),
      onHost('sqs.us-east-1.xamazonaws.com'),
      onHost('xsqs.us-east-1.amazonaws.com'),
      onHost('a.sqs.us-east-1.amazonaws.com'),
      onHost('amazonaws.com'),
      onHost('sqs.amazonaws.com'),
      onHost('queue.amazonaws.com.cn'),
      // Other AWS hosts
      onHost('sqs.s3.amazonaws.com'),
      onHost('sqs.s3-us-west-2.amazonaws.com'),
      onHost('sqs.s3-accelerate.amazonaws.com'),
      // The SDK's names for the FIPS endpoints of a region, which aren't regions
      onHost('sqs.fips-us-east-1.amazonaws.com'),
      onHost('fips-us-east-1.queue.amazonaws.com'),
      onHost('orders.s3.us-east-1.amazonaws.com'),
      onHost('ec2-203-0-113-9.compute-1.amazonaws.com'),
      onHost('sns.us-east-1.amazonaws.com'),
      onHost('x.execute-api.us-east-1.amazonaws.com'),
      onHost('vpce-1.sns.us-east-1.vpce.amazonaws.com'),
      onHost('us-east-1.queue.api.aws'),
      // Underscores, which no AWS host has
      onHost('_sqs.us-east-1.amazonaws.com'),
      onHost('sqs.us_east-1.amazonaws.com'),
      onHost('vpce-1_a.sqs.us-east-1.vpce.amazonaws.com'),
      `${underscored}${PATH}`,
      // Credentials
      `https://user:pass@sqs.us-east-1.amazonaws.com${PATH}`,
      `https://sqs.us-east-1.amazonaws.com@internal.example${PATH}`,
      `https://sqs.us-east-1.amazonaws.com\\@internal.example${PATH}`,
      // Ports
      onHost('sqs.us-east-1.amazonaws.com:8443'),
      onHost('sqs.us-east-1.amazonaws.com:99999'),
      onHost('sqs.us-east-1.amazonaws.com:'),
      `http://sqs.us-east-1.amazonaws.com:443${PATH}`,
      // Paths
      onPath(''),
      onPath('/'),
      onPath('/orders'),
      onPath(`${PATH}/`),
      onPath(`${PATH}/x`),
      onPath(`/${PATH}`),
      onPath('/123456789012/../123456789012/orders'),
      onPath('/abc/orders'),
      onPath('/1234567890123/orders'),
      onPath(`${PATH}.fifo`),
      onPath('/123456789012/or%64ers'),
      onPath(`/123456789012/${'q'.repeat(81)}`),
      onPath(`/queue/us-east-1${PATH}`),
      // Query and fragment
      `${awsUrl}?Action=DeleteQueue`,
      `${awsUrl}#x`,
      // Written another way, most of which new URL() turns into sqs.us-east-1.amazonaws.com
      onHost('sqs.us-east-1.amazonaws.com.'),
      onHost('sqs.us-east-1.amazonaws%2ecom'),
      onHost('\uff53qs.us-east-1.amazonaws.com'),
      onHost('sqs\u3002us-east-1.amazonaws.com'),
      onHost('sqs.us-\u00adeast-1.amazonaws.com'),
      onHost('sqs.us-\teast-1.amazonaws.com'),
      ` ${awsUrl}`,
      `${awsUrl}\n`,
      `https:\\\\sqs.us-east-1.amazonaws.com${PATH}`,
      onHost('xn--qs-1ia.us-east-1.amazonaws.com'),
      `HTTPS://sqs.us-east-1.amazonaws.com${PATH}`,
      // A region of an emulator that isn't the transport's own
      onHost('sqs.elasticmq.amazonaws.com')
    ])('should reject %j', address => {
      expect(parse(address)).toBeUndefined()
    })

    it.each([
      `http://localhost:9999${PATH}`,
      `https://localhost:4566${PATH}`,
      `http://localhost${PATH}`,
      `http://user@localhost:4566${PATH}`,
      `http://localhost.internal.example:4566${PATH}`,
      `http://xlocalhost:4566${PATH}`,
      `http://x_localhost:4566${PATH}`,
      `http://127.0.0.1:4566${PATH}`,
      `http://sqs.eu-west-1.internal.example:4566${PATH}`,
      'http://localhost:4566/orders',
      'http://localhost:4566/queue/orders',
      `http://localhost:4566${PATH}?x=y`,
      `http://sqs.eu-west-1.localhost:4566/queue/us-east-1${PATH}`,
      `https://sqs.localhost.localstack.cloud.internal.example${PATH}`,
      `http://sqs.s3.localhost:4566${PATH}`,
      `http://localhost:4566/queue/s3${PATH}`
    ])('should reject %j with the endpoint http://localhost:4566', address => {
      expect(parse(address, localhost)).toBeUndefined()
    })

    it("should reject LocalStack's host when the endpoint is a VPC endpoint", () => {
      expect(
        parse(
          `https://sqs.eu-west-1.localhost.localstack.cloud${PATH}`,
          'https://vpce-1.sqs.us-west-2.vpce.amazonaws.com'
        )
      ).toBeUndefined()
      expect(
        parse(
          `http://sqs.eu-west-1.localhost.localstack.cloud:4566${PATH}`,
          'https://vpce-1.sqs.us-west-2.vpce.amazonaws.com'
        )
      ).toBeUndefined()
    })

    it.each([[123], [['orders']], [{ toString: 'orders' }], [true], [null]])(
      'should reject %j, which is not a string',
      address => {
        expect(parse(address as unknown as string)).toBeUndefined()
      }
    )
  })

  describe('when the transport has no account or region', () => {
    const { awsAccountId, awsRegion } = configuration

    it('should reject a queue name', () => {
      expect(parse('orders', undefined, { awsRegion })).toBeUndefined()
      expect(parse('orders', undefined, { awsAccountId })).toBeUndefined()
      expect(
        parse('orders', undefined, { awsRegion, awsAccountId: 'test' })
      ).toBeUndefined()
    })

    it('should reject a url on the endpoint without a region', () => {
      expect(
        parse(`${localhost}${PATH}`, localhost, { awsAccountId })
      ).toBeUndefined()
    })

    it('should accept an AWS queue url', () => {
      const queueUrl = `https://sqs.us-east-1.amazonaws.com${PATH}`
      expect(parse(queueUrl, undefined, {})).toEqual({
        queueUrl,
        region: 'us-east-1'
      })
    })
  })
})
