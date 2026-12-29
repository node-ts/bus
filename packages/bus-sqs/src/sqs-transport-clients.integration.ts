import { SNSClient } from '@aws-sdk/client-sns'
import { DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs'
import { Bus, BusInstance, handlerFor, Logger } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { SqsTransport } from './sqs-transport'
import { SqsTransportConfiguration } from './sqs-transport-configuration'
import {
  AttributeRoundTripCommand,
  isolateAwsEnvironment,
  messageTypes,
  onFirstSend
} from './test'

const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const ACCOUNT_ID = '000000000000'
const QUEUE_REGION = 'us-west-2'
const OTHER_REGION = 'eu-west-1'

jest.setTimeout(30_000)

const deleteQueues = async (queueName: string): Promise<void> => {
  const sqs = new SQSClient({
    endpoint: LOCALSTACK_ENDPOINT,
    region: QUEUE_REGION
  })
  for (const name of [queueName, `${queueName}-dead-letter`]) {
    await sqs.send(
      new DeleteQueueCommand({
        QueueUrl: `https://sqs.${QUEUE_REGION}.amazonaws.com/${ACCOUNT_ID}/${name}`
      })
    )
  }
  sqs.destroy()
}

describe('SqsTransport', () => {
  describe('when it creates its own clients', () => {
    /**
     * The host each request was for, and the region it was signed for
     */
    let requests: Set<string>
    let restoreEnvironment: () => void
    let stopRedirecting: (() => void)[]

    /**
     * Records where a client sends each request, which is AWS, and sends it to LocalStack instead. LocalStack keeps the
     * queues and topics of each region apart, by the region that requests are signed for.
     */
    const redirectRequests = (client: SQSClient | SNSClient) =>
      (client as SQSClient).middlewareStack.add(
        next => async args => {
          const request = args.request as {
            protocol: string
            hostname: string
            port?: number
            headers: Record<string, string>
          }
          const [, signingRegion] =
            /Credential=[^/]+\/\d+\/([^/]+)\//.exec(
              request.headers.authorization
            ) ?? []
          requests.add(`${request.hostname} signed for ${signingRegion}`)
          const { protocol, hostname, port } = new URL(LOCALSTACK_ENDPOINT)
          Object.assign(request, { protocol, hostname, port: Number(port) })
          return next(args)
        },
        { step: 'finalizeRequest', priority: 'low' }
      )

    const redirectClients = (environmentRegion: string | undefined) => {
      requests = new Set()
      restoreEnvironment = isolateAwsEnvironment(undefined, environmentRegion)
      stopRedirecting = [
        onFirstSend(SQSClient, redirectRequests),
        onFirstSend(SNSClient, redirectRequests)
      ]
    }

    const restoreClients = () => {
      stopRedirecting.forEach(stop => stop())
      restoreEnvironment()
    }

    describe.each<
      [string, Partial<SqsTransportConfiguration>, string | undefined]
    >([
      ['with only a queueArn', {}, undefined],
      ['with a queueArn and AWS_REGION set to another', {}, OTHER_REGION],
      [
        'with a queueArn and another awsRegion',
        { awsRegion: OTHER_REGION },
        OTHER_REGION
      ]
    ])('%s', (_, configuration, environmentRegion) => {
      const queueName = 'integration-bus-sqs-clients-region'
      const command = new AttributeRoundTripCommand()
      let bus: BusInstance
      let received: unknown
      let attributes: MessageAttributes

      beforeAll(async () => {
        redirectClients(environmentRegion)
        const handled = new EventEmitter()
        bus = Bus.configure()
          .withMessageTypes(messageTypes)
          .withTransport(
            new SqsTransport({
              queueArn: `arn:aws:sqs:${QUEUE_REGION}:${ACCOUNT_ID}:${queueName}`,
              deadLetterQueueName: `${queueName}-dead-letter`,
              waitTimeSeconds: 1,
              ...configuration
            })
          )
          .withLogger(() => Mock.ofType<Logger>().object)
          .withAutoProvision()
          .withHandler(
            handlerFor(AttributeRoundTripCommand, (...message) => {
              handled.emit('received', ...message)
            })
          )
          .build()
        await bus.initialize()
        await bus.start()

        const receipt = once(handled, 'received')
        await bus.send(command)
        ;[received, attributes] = await receipt
      })

      afterAll(async () => {
        await bus.dispose()
        restoreClients()
        await deleteQueues(queueName)
      })

      it("should send every request to the ARN's region, signed for it", () => {
        expect([...requests].sort()).toEqual([
          `sns.${QUEUE_REGION}.amazonaws.com signed for ${QUEUE_REGION}`,
          `sqs.${QUEUE_REGION}.amazonaws.com signed for ${QUEUE_REGION}`
        ])
      })

      it('should provision, send and receive', () => {
        expect(received).toEqual(command)
      })

      it("should have replies sent to the ARN's region", () => {
        expect(attributes.replyTo).toEqual(
          `https://sqs.${QUEUE_REGION}.amazonaws.com/${ACCOUNT_ID}/${queueName}`
        )
      })
    })
  })
})
