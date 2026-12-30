import {
  isServiceBusError,
  ServiceBusAdministrationClient,
  ServiceBusClient,
  ServiceBusError,
  ServiceBusMessage,
  ServiceBusReceivedMessage,
  ServiceBusReceiver,
  ServiceBusSender
} from '@azure/service-bus'
import {
  Bus,
  BusInstance,
  DefaultHandlerRegistry,
  DefaultMessageSerializer,
  EndpointNotFound,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  JsonSerializer,
  Logger,
  MessageFailure,
  MessageNotSendable,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  TransportMessage,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { defineCommand, defineEvent, Event } from '@node-ts/bus-messages'
import { IMock, It, Mock, Times } from 'typemoq'
import { AzureServiceBusTransport } from './azure-service-bus-transport'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import {
  AzureServiceBusConnectionNotConfigured,
  AzureServiceBusMessageTooLarge,
  AzureServiceBusOperationTimedOut,
  AzureServiceBusTierNotSupported,
  AzureServiceBusTopicCheckRefused,
  AzureServiceBusTransportDisposed
} from './error'

class TestEvent extends Event {
  static NAME = '@node-ts/bus-azure-service-bus/test-event'
  $name = TestEvent.NAME
  $version = 0
}

const configuration: AzureServiceBusTransportConfiguration = {
  queueName: 'orders',
  deadLetterQueueName: 'orders-dead-letter'
}

/**
 * What a bus with a handler for `TestEvent` and a custom handler passes the transport
 */
const handledMessages = {
  handledMessageNames: [TestEvent.NAME],
  topicIdentifiers: ['system-topic']
}

const provisionOptions = (
  options: Partial<TransportProvisionOptions> = {}
): TransportProvisionOptions => ({
  ...handledMessages,
  sendOnly: false,
  messageNames: ['@node-ts/bus-azure-service-bus/sent-command'],
  sendsAnyMessage: false,
  dryRun: false,
  ...options
})

const prepare = (
  sut: AzureServiceBusTransport,
  onDebug: (log: string) => void = () => undefined
) => {
  const logger = Mock.ofType<Logger>()
  logger
    .setup(l => l.debug(It.isAny(), It.isAny()))
    .callback((message: string, meta: unknown) =>
      onDebug(`${message} ${JSON.stringify(meta)}`)
    )
  sut.prepare({
    loggerFactory: () => logger.object,
    messageSerializer: new DefaultMessageSerializer(
      new JsonSerializer(),
      new DefaultHandlerRegistry(),
      { messages: {}, types: {} }
    )
  })
}

const serviceBusError = (code: ServiceBusError['code']) =>
  new ServiceBusError('rejected', code)

const alreadyExists = () =>
  Object.assign(new Error('Conflict'), {
    statusCode: 409,
    code: 'MessageEntityAlreadyExistsError'
  })

/**
 * Service Bus' number for a message on a queue, which the client gives as a `Long`
 */
const sequenceNumber = (value: number) =>
  value as unknown as ServiceBusReceivedMessage['sequenceNumber']

const receivedMessage = (
  properties: Partial<ServiceBusReceivedMessage> = {}
): ServiceBusReceivedMessage =>
  ({
    body: Buffer.from(JSON.stringify(new TestEvent())),
    messageId: 'message-1',
    subject: TestEvent.NAME,
    contentType: 'application/json',
    correlationId: 'correlation-1',
    replyTo: 'orders',
    sequenceNumber: sequenceNumber(41),
    applicationProperties: { messageId: 'message-1', 'attributes.a': 1 },
    ...properties
  }) as ServiceBusReceivedMessage

/**
 * A started transport over mocked clients, and a `deliver` that hands it a message as the client's receiver does
 */
const startedTransport = async (
  concurrency = 1,
  onDebug?: (log: string) => void
) => {
  const client = Mock.ofType<ServiceBusClient>()
  const receiver = Mock.ofType<ServiceBusReceiver>()
  const sender = Mock.ofType<ServiceBusSender>()
  client
    .setup(c => c.createReceiver(It.isAny(), It.isAny()))
    .returns(() => receiver.object)
  client.setup(c => c.createSender(It.isAny())).returns(() => sender.object)
  receiver.setup(r => r.close()).returns(async () => undefined)
  let deliver: (message: ServiceBusReceivedMessage) => Promise<void>
  receiver
    .setup(r => r.subscribe(It.isAny(), It.isAny()))
    .callback(({ processMessage }) => {
      deliver = processMessage
    })
    .returns(() => ({ close: async () => undefined }))
  const sut = new AzureServiceBusTransport(configuration, client.object)
  prepare(sut, onDebug)
  await sut.connect({ concurrency })
  await sut.start()
  return {
    sut,
    client,
    receiver,
    sender,
    deliver: async (message: ServiceBusReceivedMessage) => deliver(message)
  }
}

const toTransportMessage = (
  raw: ServiceBusReceivedMessage,
  failedAttempts = 0
): TransportMessage<ServiceBusReceivedMessage> => ({
  id: raw.messageId?.toString(),
  raw,
  domainMessage: new TestEvent(),
  attributes: { attributes: {}, stickyAttributes: {} },
  failedAttempts
})

describe('AzureServiceBusTransport', () => {
  describe('when connecting without a connection string, credential or client', () => {
    let error: unknown

    beforeAll(async () => {
      const sut = new AzureServiceBusTransport(configuration)
      prepare(sut)
      error = await sut.connect({ concurrency: 1 }).catch(e => e)
    })

    it('should throw AzureServiceBusConnectionNotConfigured', () => {
      expect(error).toBeInstanceOf(AzureServiceBusConnectionNotConfigured)
    })
  })

  describe('when a dry run is provisioned', () => {
    const administrationClient = Mock.ofType<ServiceBusAdministrationClient>()
    let plan: ProvisioningPlan

    beforeAll(async () => {
      const sut = new AzureServiceBusTransport(
        configuration,
        undefined,
        administrationClient.object
      )
      prepare(sut)
      plan = await sut.provision(provisionOptions({ dryRun: true }))
    })

    it('should make no calls', () => {
      administrationClient.verify(
        a => a.getNamespaceProperties(),
        Times.never()
      )
      administrationClient.verify(
        a => a.createTopic(It.isAny(), It.isAny()),
        Times.never()
      )
      administrationClient.verify(
        a => a.createQueue(It.isAny(), It.isAny()),
        Times.never()
      )
    })

    it('should plan a topic for each message it sends and handles, but not for external topics', () => {
      expect(
        plan.resources
          .filter(({ type }) => type === 'azure-service-bus-topic')
          .map(({ name }) => name)
      ).toEqual([
        'node-ts-bus-azure-service-bus-sent-command',
        'node-ts-bus-azure-service-bus-test-event'
      ])
    })

    it('should plan the dead letter queue before the service queue that forwards to it', () => {
      expect(
        plan.resources.filter(({ type }) => type === 'azure-service-bus-queue')
      ).toEqual([
        {
          type: 'azure-service-bus-queue',
          name: 'orders-dead-letter',
          properties: {}
        },
        {
          type: 'azure-service-bus-queue',
          name: 'orders',
          properties: {
            lockDuration: 'PT1M',
            maxDeliveryCount: 10,
            forwardDeadLetteredMessagesTo: 'orders-dead-letter'
          }
        }
      ])
    })

    it('should plan a forwarding subscription on each handled and external topic', () => {
      expect(
        plan.resources.filter(
          ({ type }) => type === 'azure-service-bus-subscription'
        )
      ).toEqual([
        {
          type: 'azure-service-bus-subscription',
          name: 'node-ts-bus-azure-service-bus-test-event/subscriptions/orders',
          properties: {
            topicName: 'node-ts-bus-azure-service-bus-test-event',
            subscriptionName: 'orders',
            forwardTo: 'orders',
            forwardDeadLetteredMessagesTo: 'orders-dead-letter'
          }
        },
        {
          type: 'azure-service-bus-subscription',
          name: 'system-topic/subscriptions/orders',
          properties: {
            topicName: 'system-topic',
            subscriptionName: 'orders',
            forwardTo: 'orders',
            forwardDeadLetteredMessagesTo: 'orders-dead-letter',
            externalTopic: true
          }
        }
      ])
    })

    it('should plan the roles to receive from and send to the queue, and send to its topics', () => {
      expect(plan.runtimePermissions).toEqual({
        format: 'azure-rbac',
        document: {
          roleAssignments: [
            {
              role: 'Azure Service Bus Data Receiver',
              roleDefinitionId: '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0',
              scope: '/queues/orders'
            },
            {
              role: 'Azure Service Bus Data Sender',
              roleDefinitionId: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39',
              scope: '/queues/orders'
            },
            {
              role: 'Azure Service Bus Data Sender',
              roleDefinitionId: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39',
              scope: '/topics/node-ts-bus-azure-service-bus-sent-command'
            },
            {
              role: 'Azure Service Bus Data Sender',
              roleDefinitionId: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39',
              scope: '/topics/node-ts-bus-azure-service-bus-test-event'
            }
          ]
        }
      })
    })
  })

  describe('when a scheduler that sends any message is provisioned', () => {
    let plan: ProvisioningPlan

    beforeAll(async () => {
      const sut = new AzureServiceBusTransport(configuration)
      prepare(sut)
      plan = await sut.provision(
        provisionOptions({
          dryRun: true,
          sendOnly: true,
          sendsAnyMessage: true
        })
      )
    })

    it('should plan the role to send to the whole namespace, and none to receive', () => {
      expect(plan.runtimePermissions?.document).toEqual({
        roleAssignments: [
          {
            role: 'Azure Service Bus Data Sender',
            roleDefinitionId: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39',
            scope: ''
          }
        ]
      })
    })
  })

  describe('when provisioning a namespace on the Basic tier', () => {
    const administrationClient = Mock.ofType<ServiceBusAdministrationClient>()
    let error: unknown

    beforeAll(async () => {
      administrationClient
        .setup(a => a.getNamespaceProperties())
        .returns(async () => ({ name: 'ns', messagingSku: 'Basic' }) as any)
      const sut = new AzureServiceBusTransport(
        configuration,
        undefined,
        administrationClient.object
      )
      prepare(sut)
      error = await sut.provision(provisionOptions()).catch(e => e)
    })

    it('should throw AzureServiceBusTierNotSupported', () => {
      expect(error).toBeInstanceOf(AzureServiceBusTierNotSupported)
      expect(error).toMatchObject({ namespace: 'ns', tier: 'Basic' })
    })

    it('should create nothing', () => {
      administrationClient.verify(
        a => a.createTopic(It.isAny(), It.isAny()),
        Times.never()
      )
    })
  })

  describe('when provisioning entities that exist', () => {
    const administrationClient = Mock.ofType<ServiceBusAdministrationClient>()

    beforeAll(async () => {
      administrationClient
        .setup(a => a.getNamespaceProperties())
        .returns(async () => ({ name: 'ns', messagingSku: 'Standard' }) as any)
      administrationClient
        .setup(a => a.createTopic(It.isAny(), It.isAny()))
        .returns(async () => Promise.reject(alreadyExists()))
      administrationClient
        .setup(a => a.createQueue(It.isAny(), It.isAny()))
        .returns(async () => Promise.reject(alreadyExists()))
      administrationClient
        .setup(a => a.createSubscription(It.isAny(), It.isAny(), It.isAny()))
        .returns(async () => Promise.reject(alreadyExists()))
      // The service queue doesn't forward its dead letters yet
      administrationClient
        .setup(a => a.getQueue('orders'))
        .returns(
          async () =>
            ({
              name: 'orders',
              lockDuration: 'PT1M',
              maxDeliveryCount: 10,
              defaultMessageTimeToLive: 'PT30M'
            }) as any
        )
      // Service Bus reports where a subscription forwards to as a URL
      administrationClient
        .setup(a => a.getSubscription(It.isAny(), It.isAny()))
        .returns(
          async () =>
            ({
              forwardTo: 'sb://ns.servicebus.windows.net/Orders',
              forwardDeadLetteredMessagesTo:
                'sb://ns.servicebus.windows.net/orders-dead-letter'
            }) as any
        )
      const sut = new AzureServiceBusTransport(
        configuration,
        undefined,
        administrationClient.object
      )
      prepare(sut)
      await sut.provision(provisionOptions())
    })

    it('should update a queue whose settings differ', () => {
      administrationClient.verify(
        a =>
          a.updateQueue(
            It.isObjectWith({
              name: 'orders',
              forwardDeadLetteredMessagesTo: 'orders-dead-letter'
            }) as any
          ),
        Times.once()
      )
    })

    // The emulator's answer to an update can't be parsed, so this isn't an integration test
    it("should keep the queue's other settings", () => {
      administrationClient.verify(
        a =>
          a.updateQueue(
            It.isObjectWith({ defaultMessageTimeToLive: 'PT30M' }) as any
          ),
        Times.once()
      )
    })

    it('should leave subscriptions that already forward to the queue as they are', () => {
      administrationClient.verify(
        a => a.updateSubscription(It.isAny()),
        Times.never()
      )
    })
  })

  describe('when publishing to a topic that does not exist', () => {
    let error: unknown

    beforeAll(async () => {
      const { sut, sender } = await startedTransport()
      sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .returns(async () =>
          Promise.reject(serviceBusError('MessagingEntityNotFound'))
        )
      error = await sut.publish(new TestEvent()).catch(e => e)
    })

    it('should throw ResourcesNotProvisioned naming the topic', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        'Service Bus topic node-ts-bus-azure-service-bus-test-event'
      ])
    })
  })

  // The emulator accepts any key, so Service Bus' refusal is made up
  describe('when Service Bus does not allow the service to send to a topic', () => {
    let refusal: ServiceBusError
    let sut: AzureServiceBusTransport

    beforeEach(async () => {
      refusal = serviceBusError('UnauthorizedAccess')
      const started = await startedTransport()
      sut = started.sut
      started.sender
        .setup(async s => s.createMessageBatch(It.isAny()))
        .returns(async () => Promise.reject(refusal))
      started.sender.setup(s => s.close()).returns(async () => undefined)
    })

    it('should reject a send with the error of the client, as it always has', async () => {
      const error: unknown = await sut
        .publish(new TestEvent())
        .catch((e: unknown) => e)
      expect(error).toBe(refusal)
      expect(error).toBeInstanceOf(ServiceBusError)
      expect(isServiceBusError(error)).toEqual(true)
      expect(refusal.name).toEqual('ServiceBusError')
      expect(refusal.code).toEqual('UnauthorizedAccess')
    })

    it('should add the topic, the message and the fix to its text, without saying that the topic is missing', async () => {
      await sut.publish(new TestEvent()).catch(() => undefined)
      const topicName = 'node-ts-bus-azure-service-bus-test-event'
      expect(refusal.message).toMatch(
        new RegExp(
          `^rejected\\. .*can't send ${TestEvent.NAME}, .*topic ${topicName}\\. .*--permissions.*withSentMessages\\(\\).*bus provision`
        )
      )
      expect(refusal.message).not.toContain("doesn't exist")
      expect(refusal.stack).toContain(refusal.message)
    })

    it('should reject the check of its topics, naming them', async () => {
      const error = (await sut
        .findMissingMessageTopics([TestEvent.NAME])
        .catch((e: unknown) => e)) as AzureServiceBusTopicCheckRefused
      expect(error).toBeInstanceOf(AzureServiceBusTopicCheckRefused)
      expect(error.topicNames).toEqual([
        'node-ts-bus-azure-service-bus-test-event'
      ])
      expect(error.message).not.toContain("doesn't exist")
      expect(error.cause).toBe(refusal)
    })
  })

  describe('when replying to a queue that does not exist, and its sender does not close', () => {
    const address = 'missing-queue'
    const logs: string[] = []
    let error: unknown

    beforeAll(async () => {
      const { sut, sender } = await startedTransport(1, message =>
        logs.push(message)
      )
      sender
        .setup(s => s.createMessageBatch(It.isAny()))
        .returns(async () =>
          Promise.reject(serviceBusError('MessagingEntityNotFound'))
        )
      sender
        .setup(s => s.close())
        .returns(async () => Promise.reject(new Error(`${address} failed`)))
      error = await sut
        .sendToAddress(address, new TestEvent())
        .catch((e: unknown) => e)
    })

    it('should throw EndpointNotFound', () => {
      expect(error).toBeInstanceOf(EndpointNotFound)
    })

    it('should log that it did not close, without the return address', () => {
      expect(logs.join()).toContain('Could not close the sender')
      expect(logs.join()).not.toContain(address)
    })
  })

  describe('when Service Bus rejects a message as too large', () => {
    let error: unknown

    beforeAll(async () => {
      const { sut, sender } = await startedTransport()
      sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .returns(async () =>
          Promise.reject(serviceBusError('MessageSizeExceeded'))
        )
      error = await sut.publish(new TestEvent()).catch(e => e)
    })

    it('should throw AzureServiceBusMessageTooLarge naming the message', () => {
      expect(error).toBeInstanceOf(AzureServiceBusMessageTooLarge)
      expect(error).toMatchObject({ messageName: TestEvent.NAME })
    })
  })

  describe('when returning a message', () => {
    const raw = receivedMessage()
    let scheduled: ServiceBusMessage
    let receiver: IMock<ServiceBusReceiver>
    const returnedAt = Date.now()

    beforeAll(async () => {
      const started = await startedTransport()
      receiver = started.receiver
      started.sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .callback((message: ServiceBusMessage) => {
          scheduled = message
        })
        .returns(async () => undefined)
      await started.sut.returnMessage(toTransportMessage(raw, 2), 5_000)
    })

    it('should schedule a copy for the delay from now', () => {
      expect(
        scheduled.scheduledEnqueueTimeUtc!.getTime()
      ).toBeGreaterThanOrEqual(returnedAt + 5_000)
      expect(scheduled.body).toEqual(raw.body)
    })

    it('should count one more failed attempt on the copy', () => {
      expect(scheduled.applicationProperties).toMatchObject({
        failedAttempts: 3,
        messageId: 'message-1',
        'attributes.a': 1
      })
    })

    it("should give the copy a native message id of the bus' id, the original's sequence number and the attempt", () => {
      expect(scheduled.messageId).toEqual('message-1:41:3')
    })

    it('should renew the lock of the original', () => {
      receiver.verify(r => r.renewMessageLock(raw), Times.once())
    })

    it('should complete the original', () => {
      receiver.verify(r => r.completeMessage(raw), Times.once())
    })
  })

  describe('when returning a message whose lock is lost', () => {
    const raw = receivedMessage()
    let receiver: IMock<ServiceBusReceiver>
    let sender: IMock<ServiceBusSender>
    let error: unknown

    beforeAll(async () => {
      const started = await startedTransport()
      receiver = started.receiver
      sender = started.sender
      receiver
        .setup(r => r.renewMessageLock(It.isAny()))
        .returns(async () => Promise.reject(serviceBusError('MessageLockLost')))
      error = await started.sut
        .returnMessage(toTransportMessage(raw), 5_000)
        .catch(e => e)
    })

    it('should throw the error from Service Bus', () => {
      expect(error).toMatchObject({ code: 'MessageLockLost' })
    })

    it('should not schedule a copy, since the original is delivered again', () => {
      sender.verify(s => s.sendMessages(It.isAny(), It.isAny()), Times.never())
    })

    it('should not complete the original', () => {
      receiver.verify(r => r.completeMessage(It.isAny()), Times.never())
    })
  })

  describe('when returning a message that is too large to retry', () => {
    // The copy is refused by Service Bus, or by the transport, which measures its properties
    const messages: [string, ServiceBusReceivedMessage][] = [
      ['in all', receivedMessage()],
      [
        'in its properties',
        receivedMessage({
          applicationProperties: { a: 'x'.repeat(65_300) }
        })
      ]
    ]

    describe.each(messages)('with a copy too large %s', (_, message) => {
      let receiver: IMock<ServiceBusReceiver>
      let error: unknown
      let isReleased = false
      let wasReleasedByReturning: boolean

      beforeAll(async () => {
        const started = await startedTransport()
        receiver = started.receiver
        started.sender
          .setup(s => s.sendMessages(It.isAny(), It.isAny()))
          .returns(async () =>
            Promise.reject(serviceBusError('MessageSizeExceeded'))
          )
        // The client asks for another message when the callback is released
        void started.deliver(message).then(() => (isReleased = true))
        const read = (await started.sut.readNextMessage())!
        error = await started.sut.returnMessage(read, 5_000).catch(e => e)
        // Its callback returns a few promises after it's released
        await new Promise(resolve => setImmediate(resolve))
        wasReleasedByReturning = isReleased
        await started.sut.fail(read, {
          error: { name: 'Error', message: 'The handler failed' },
          failedAttempts: 1,
          endpoint: 'orders',
          messageId: undefined,
          failedAt: new Date().toISOString()
        })
      })

      it('should throw MessageNotSendable, which has the bus dead-letter it', () => {
        expect(error).toBeInstanceOf(MessageNotSendable)
        receiver.verify(
          r => r.deadLetterMessage(It.isAny(), It.isAny()),
          Times.once()
        )
      })

      it('should hold the message until it is dead-lettered', () => {
        receiver.verify(r => r.completeMessage(It.isAny()), Times.never())
        receiver.verify(r => r.abandonMessage(It.isAny()), Times.never())
        expect(wasReleasedByReturning).toEqual(false)
        expect(isReleased).toEqual(true)
      })
    })
  })

  describe('when Service Bus refuses the copy of a message being returned at once', () => {
    let receiver: IMock<ServiceBusReceiver>
    let error: unknown

    beforeAll(async () => {
      const started = await startedTransport()
      receiver = started.receiver
      started.sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .returns(async () => Promise.reject(serviceBusError('QuotaExceeded')))
      error = await started.sut
        .returnMessage(toTransportMessage(receivedMessage()), 5_000)
        .catch(e => e)
    })

    it('should throw the error from Service Bus', () => {
      expect(error).toMatchObject({ code: 'QuotaExceeded' })
    })

    it('should not settle the original, which would use up its deliveries in moments', () => {
      receiver.verify(r => r.abandonMessage(It.isAny()), Times.never())
      receiver.verify(r => r.completeMessage(It.isAny()), Times.never())
    })
  })

  describe('when returning messages with the same id and attempt', () => {
    const copyIds: unknown[] = []

    beforeAll(async () => {
      const { sut, sender } = await startedTransport()
      sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .callback((message: ServiceBusMessage) =>
          copyIds.push(message.messageId)
        )
        .returns(async () => undefined)
      // As when a dead letter is replayed with its failed attempts reset, and gets a new sequence number
      for (const sequence of [41, 97]) {
        await sut.returnMessage(
          toTransportMessage(
            receivedMessage({ sequenceNumber: sequenceNumber(sequence) })
          ),
          0
        )
      }
    })

    it("should give each copy its own id, so duplicate detection doesn't drop one", () => {
      expect(copyIds).toEqual(['message-1:41:1', 'message-1:97:1'])
    })
  })

  describe('when returning a message whose id is as long as Service Bus allows', () => {
    let copyId: string

    beforeAll(async () => {
      const { sut, sender } = await startedTransport()
      sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .callback((message: ServiceBusMessage) => {
          copyId = message.messageId as string
        })
        .returns(async () => undefined)
      await sut.returnMessage(
        toTransportMessage(
          receivedMessage({
            applicationProperties: { messageId: 'x'.repeat(128) }
          })
        ),
        0
      )
    })

    it("should shorten it, so the copy's id isn't rejected", () => {
      expect(copyId).toEqual(`${'x'.repeat(123)}:41:1`)
    })
  })

  describe('when retrying a message several times', () => {
    const json = JSON.stringify(new TestEvent())
    // Every form the client gives a body in: the bytes of one or several data sections, or an AMQP value
    const bodies: [string, unknown][] = [
      ['bytes', Buffer.from(json)],
      [
        'several sections of bytes',
        [Buffer.from(json.slice(0, 9)), Buffer.from(json.slice(9))]
      ],
      ['a string value', json],
      ['an object value', { ...new TestEvent() }]
    ]

    describe.each(bodies)('with a body of %s', (_, body) => {
      const messageNames: (string | undefined)[] = []

      beforeAll(async () => {
        const { sut, sender, deliver } = await startedTransport()
        let next = receivedMessage({ body })
        sender
          .setup(s => s.sendMessages(It.isAny(), It.isAny()))
          .callback((copy: ServiceBusMessage) => {
            // The client sends bytes as they are, and anything else as JSON
            next = receivedMessage({
              ...(copy as Partial<ServiceBusReceivedMessage>),
              body: Buffer.isBuffer(copy.body)
                ? copy.body
                : Buffer.from(JSON.stringify(copy.body))
            })
          })
          .returns(async () => undefined)
        for (let attempt = 0; attempt < 4; attempt++) {
          // Not awaited: the callback is held until the message is settled
          void deliver(next)
          const message = await sut.readNextMessage()
          messageNames.push(message?.domainMessage.$name)
          if (message) {
            await sut.returnMessage(message, 0)
          }
        }
      })

      it('should read the same message each time', () => {
        expect(messageNames).toEqual(Array(4).fill(TestEvent.NAME))
      })
    })
  })

  describe('when more messages are delivered than the concurrency, as after a reconnect', () => {
    const released: string[] = []

    beforeAll(async () => {
      const { sut, deliver } = await startedTransport(1)
      const messages = ['first', 'second'].map(messageId =>
        receivedMessage({ messageId })
      )
      messages.forEach(message => {
        // The client asks for another message when the callback is released
        void deliver(message).then(() =>
          released.push(message.messageId as string)
        )
      })
      for (const message of messages) {
        await sut.deleteMessage(toTransportMessage(message))
      }
    })

    it('should not ask for another message until it holds no more than the concurrency', () => {
      expect(released).toEqual(['second'])
    })
  })

  describe('when the transport disconnects after holding more messages than the concurrency', () => {
    const released: string[] = []

    beforeAll(async () => {
      const { sut, deliver } = await startedTransport(1)
      const messages = ['first', 'second'].map(messageId =>
        receivedMessage({ messageId })
      )
      messages.forEach(message => {
        void deliver(message).then(() =>
          released.push(message.messageId as string)
        )
      })
      await sut.deleteMessage(toTransportMessage(messages[0]))
      await sut.stop()
      await sut.dispose()
    })

    it('should release every callback, so the client is not left waiting for one', () => {
      expect(released.sort()).toEqual(['first', 'second'])
    })
  })

  describe('when settling a message whose link has closed, as after a reconnect', () => {
    const raw = {
      ...receivedMessage({ lockToken: 'lock-1' }),
      delivery: { link: { is_open: () => false } }
    }
    const completed: any[] = []

    beforeAll(async () => {
      const { sut, receiver } = await startedTransport()
      receiver
        .setup(r => r.completeMessage(It.isAny()))
        .callback(message => completed.push(message))
        .returns(async () => undefined)
      await sut.deleteMessage(toTransportMessage(raw))
    })

    it('should settle it once, by its lock token rather than on the link', () => {
      expect(completed).toHaveLength(1)
      expect(completed[0].lockToken).toEqual('lock-1')
      expect(completed[0].delivery.link).toBeUndefined()
    })
  })

  describe('when the client does not answer', () => {
    const raw = {
      ...receivedMessage({ lockToken: 'lock-1' }),
      delivery: { link: { is_open: () => true } }
    }
    const unanswered = async () => new Promise<never>(() => undefined)

    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('should settle a message by its lock token if its link does not answer in 10 seconds', async () => {
      const { sut, receiver } = await startedTransport()
      const completed: any[] = []
      receiver
        .setup(r => r.completeMessage(It.isAny()))
        .callback(message => completed.push(message))
        .returns(async () =>
          completed.length === 1 ? unanswered() : undefined
        )
      const deleted = sut.deleteMessage(toTransportMessage(raw))
      await jest.advanceTimersByTimeAsync(10_000)
      await deleted
      expect(completed.map(({ delivery }) => !!delivery.link)).toEqual([
        true,
        false
      ])
    })

    it('should throw AzureServiceBusOperationTimedOut if that does not answer in 10 seconds either', async () => {
      const { sut, receiver } = await startedTransport()
      receiver
        .setup(r => r.completeMessage(It.isAny()))
        .returns(async () => unanswered())
      const error = sut.deleteMessage(toTransportMessage(raw)).catch(e => e)
      await jest.advanceTimersByTimeAsync(20_000)
      expect(await error).toBeInstanceOf(AzureServiceBusOperationTimedOut)
    })

    it('should abandon a message whose retry copy is not accepted in 10 seconds, so it is delivered again at once', async () => {
      const { sut, receiver, sender } = await startedTransport()
      sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .returns(async () => unanswered())
      const error = sut.returnMessage(toTransportMessage(raw), 0).catch(e => e)
      await jest.advanceTimersByTimeAsync(10_001) // It's abandoned in the next turn
      expect(await error).toBeInstanceOf(AzureServiceBusOperationTimedOut)
      receiver.verify(r => r.abandonMessage(It.isAny()), Times.once())
      receiver.verify(r => r.completeMessage(It.isAny()), Times.never())
    })

    it('should throw that the retry copy was not accepted even if the message can not be abandoned', async () => {
      const { sut, receiver, sender } = await startedTransport()
      sender
        .setup(s => s.sendMessages(It.isAny(), It.isAny()))
        .returns(async () => unanswered())
      receiver
        .setup(r => r.abandonMessage(It.isAny()))
        .returns(async () => Promise.reject(serviceBusError('MessageLockLost')))
      const error = sut.returnMessage(toTransportMessage(raw), 0).catch(e => e)
      await jest.advanceTimersByTimeAsync(10_001)
      expect(await error).toMatchObject({ operation: 'schedule the retry' })
    })

    it('should make no retry copy if the lock is not renewed in 10 seconds', async () => {
      const { sut, receiver, sender } = await startedTransport()
      receiver
        .setup(r => r.renewMessageLock(It.isAny()))
        .returns(async () => unanswered())
      const error = sut.returnMessage(toTransportMessage(raw), 0).catch(e => e)
      await jest.advanceTimersByTimeAsync(10_000)
      expect(await error).toBeInstanceOf(AzureServiceBusOperationTimedOut)
      sender.verify(s => s.sendMessages(It.isAny(), It.isAny()), Times.never())
    })

    it('should not send a message whose topic is only created after its time limit', async () => {
      const { client, sender } = await startedTransport()
      const administrationClient = Mock.ofType<ServiceBusAdministrationClient>()
      let createTopic: () => void
      administrationClient
        .setup(a => a.createTopic(It.isAny()))
        .returns(
          async () =>
            new Promise(resolve => {
              createTopic = () => resolve(undefined as any)
            })
        )
      const sut = new AzureServiceBusTransport(
        configuration,
        client.object,
        administrationClient.object
      )
      prepare(sut)
      await sut.initialize({
        ...handledMessages,
        sendOnly: false,
        isHandled: () => false,
        verifyResources: false,
        autoProvision: true
      })
      const error = sut
        .publish(new TestEvent(), undefined, { timeoutMs: 1_000 })
        .catch(e => e)
      await jest.advanceTimersByTimeAsync(1_000)
      expect(await error).toBeInstanceOf(AzureServiceBusOperationTimedOut)
      createTopic!()
      await jest.advanceTimersByTimeAsync(0)
      sender.verify(s => s.sendMessages(It.isAny(), It.isAny()), Times.never())
    })

    it('should start again once the previous link closes, however long that takes', async () => {
      const { sut, receiver, client } = await startedTransport()
      receiver.reset()
      receiver
        .setup(r => r.subscribe(It.isAny(), It.isAny()))
        .returns(() => ({ close: async () => undefined }))
      receiver
        .setup(r => r.close())
        .returns(
          async () => new Promise(resolve => setTimeout(resolve, 15_000))
        )
      const started = sut.start()
      await jest.advanceTimersByTimeAsync(15_000)
      await expect(started).resolves.toBeUndefined()
      client.verify(
        c => c.createReceiver(It.isAny(), It.isAny()),
        Times.exactly(2)
      )
    })

    it('should not start again once it is disposed while it waits for the previous link', async () => {
      const { sut, receiver, client } = await startedTransport()
      receiver.reset()
      receiver.setup(r => r.close()).returns(async () => unanswered())
      const error = sut.start().catch(e => e)
      await sut.dispose({ signal: AbortSignal.abort() })
      expect(await error).toBeInstanceOf(AzureServiceBusTransportDisposed)
      client.verify(c => c.createReceiver(It.isAny(), It.isAny()), Times.once())
    })

    it('should disconnect without it', async () => {
      const receiver = Mock.ofType<ServiceBusReceiver>()
      const client = Mock.ofType<ServiceBusClient>()
      client
        .setup(c => c.createReceiver(It.isAny(), It.isAny()))
        .returns(() => receiver.object)
      receiver
        .setup(r => r.subscribe(It.isAny(), It.isAny()))
        .returns(() => ({ close: async () => undefined }))
      receiver.setup(r => r.close()).returns(async () => unanswered())
      const sut = new AzureServiceBusTransport(configuration, client.object)
      prepare(sut)
      await sut.connect({ concurrency: 1 })
      await sut.start()
      await sut.stop()
      const outcome = Promise.race([
        sut.dispose().then(() => 'disconnected'),
        new Promise(resolve => setTimeout(resolve, 30_000, 'waiting'))
      ])
      await jest.advanceTimersByTimeAsync(30_000)
      expect(await outcome).toEqual('disconnected')
    })

    it('should stop without it', async () => {
      const { sut, receiver, deliver } = await startedTransport()
      receiver
        .setup(r => r.abandonMessage(It.isAny()))
        .returns(async () => unanswered())
      void deliver(raw)
      const stopped = sut.stop()
      await jest.advanceTimersByTimeAsync(20_000)
      await expect(stopped).resolves.toBeUndefined()
    })
  })

  describe('when the client fails to settle a message after several attempts', () => {
    let error: unknown

    beforeAll(async () => {
      const { sut, receiver } = await startedTransport()
      receiver
        .setup(r => r.completeMessage(It.isAny()))
        .returns(async () =>
          Promise.reject(
            new AggregateError([
              serviceBusError('ServiceTimeout'),
              serviceBusError('MessageLockLost')
            ])
          )
        )
      error = await sut
        .deleteMessage(toTransportMessage(receivedMessage()))
        .catch(e => e)
    })

    it("should throw the last attempt's error, which has the cause", () => {
      expect(error).toMatchObject({ code: 'MessageLockLost' })
    })
  })

  describe('when the transport is started again while a message is being handled', () => {
    const released: string[] = []

    beforeAll(async () => {
      const { sut, deliver } = await startedTransport(1)
      void deliver(receivedMessage({ messageId: 'before' }))
      await sut.readNextMessage()
      await sut.stop()
      await sut.start()
      const message = receivedMessage({ messageId: 'after' })
      void deliver(message).then(() => released.push('after'))
      await sut.deleteMessage(toTransportMessage(message))
    })

    it("should not count the previous receiver's message towards the concurrency", () => {
      expect(released).toEqual(['after'])
    })
  })

  describe('when the lock of a delivered message expires before it is read', () => {
    const expired = () =>
      receivedMessage({
        messageId: 'expired',
        lockedUntilUtc: new Date(Date.now() - 1_000)
      })

    describe('and the lock is lost', () => {
      let result: TransportMessage<ServiceBusReceivedMessage> | undefined

      beforeAll(async () => {
        const { sut, receiver, deliver } = await startedTransport(2)
        receiver
          .setup(r => r.renewMessageLock(It.isAny()))
          .returns(async () =>
            Promise.reject(serviceBusError('MessageLockLost'))
          )
        void deliver(expired())
        void deliver(
          receivedMessage({
            messageId: 'locked',
            lockedUntilUtc: new Date(Date.now() + 60_000)
          })
        )
        result = await sut.readNextMessage()
      })

      it('should skip it and read the next message', () => {
        expect(result?.id).toEqual('locked')
      })
    })

    describe('and the lock can be renewed, as when the clock is ahead of Service Bus', () => {
      let result: TransportMessage<ServiceBusReceivedMessage> | undefined

      beforeAll(async () => {
        const { sut, deliver } = await startedTransport()
        void deliver(expired())
        result = await sut.readNextMessage()
      })

      it('should read it', () => {
        expect(result?.id).toEqual('expired')
      })
    })
  })

  describe('when the service queue can not be checked', () => {
    let error: unknown

    beforeAll(async () => {
      const { sut, client, receiver } = await startedTransport()
      client
        .setup(c => c.createReceiver(It.isAny()))
        .returns(() => receiver.object)
      receiver
        .setup(r => r.peekMessages(It.isAny(), It.isAny()))
        .returns(async () =>
          Promise.reject(serviceBusError('UnauthorizedAccess'))
        )
      error = await sut
        .initialize({
          ...handledMessages,
          sendOnly: false,
          isHandled: () => false,
          verifyResources: true,
          autoProvision: false
        })
        .catch(e => e)
    })

    it('should throw the error from Service Bus, not that the queue is missing', () => {
      expect(error).toMatchObject({ code: 'UnauthorizedAccess' })
    })
  })

  describe('when verifying a subscription that forwards elsewhere', () => {
    let error: unknown

    beforeAll(async () => {
      const { client, receiver } = await startedTransport()
      client
        .setup(c => c.createReceiver(It.isAny()))
        .returns(() => receiver.object)
      const administrationClient = Mock.ofType<ServiceBusAdministrationClient>()
      administrationClient
        .setup(a => a.queueExists(It.isAny()))
        .returns(async () => true)
      administrationClient
        .setup(a => a.topicExists(It.isAny()))
        .returns(async () => true)
      administrationClient
        .setup(a => a.subscriptionExists(It.isAny(), It.isAny()))
        .returns(async () => true)
      administrationClient
        .setup(a => a.getSubscription(It.isAny(), It.isAny()))
        .returns(
          async (topicName: string) =>
            ({
              forwardTo: `sb://ns.servicebus.windows.net/${topicName === 'system-topic' ? 'orders' : 'billing'}`,
              forwardDeadLetteredMessagesTo:
                'sb://ns.servicebus.windows.net/orders-dead-letter'
            }) as any
        )
      const sut = new AzureServiceBusTransport(
        { ...configuration, verifySubscriptions: true },
        client.object,
        administrationClient.object
      )
      prepare(sut)
      error = await sut
        .initialize({
          ...handledMessages,
          sendOnly: false,
          isHandled: () => false,
          verifyResources: true,
          autoProvision: false
        })
        .catch(e => e)
    })

    it('should throw ResourcesNotProvisioned naming only that subscription and where it should forward', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        'Service Bus subscription orders on topic node-ts-bus-azure-service-bus-test-event, forwarding to orders and its dead letters to orders-dead-letter'
      ])
    })
  })

  describe('when failing a message', () => {
    const raw = receivedMessage()
    const failure: MessageFailure = {
      error: { name: 'ValidationError', message: 'Bad input' },
      failedAttempts: 3,
      endpoint: 'orders',
      messageId: 'message-1',
      failedAt: new Date().toISOString()
    }
    let options: Record<string, unknown>

    beforeAll(async () => {
      const { sut, receiver } = await startedTransport()
      receiver
        .setup(r => r.deadLetterMessage(It.isAny(), It.isAny()))
        .callback((_, deadLetterOptions: Record<string, unknown>) => {
          options = deadLetterOptions
        })
        .returns(async () => undefined)
      await sut.fail(toTransportMessage(raw), failure)
    })

    it('should dead-letter it with the error as the reason and description', () => {
      expect(options).toMatchObject({
        deadLetterReason: 'ValidationError',
        deadLetterErrorDescription: 'Bad input'
      })
    })

    it('should add the failure metadata', () => {
      expect(
        fromFailureHeader(options[FAILURE_HEADER] as string)
      ).toMatchObject(failure)
    })

    it('should reset its failed attempts, so a replay starts again', () => {
      expect(options.failedAttempts).toEqual(0)
    })
  })

  describe('when reading a message whose body can not be parsed', () => {
    let result: unknown
    let deadLetterOptions: Record<string, unknown>

    beforeAll(async () => {
      const client = Mock.ofType<ServiceBusClient>()
      const receiver = Mock.ofType<ServiceBusReceiver>()
      client
        .setup(c => c.createReceiver(It.isAny(), It.isAny()))
        .returns(() => receiver.object)
      receiver
        .setup(r => r.deadLetterMessage(It.isAny(), It.isAny()))
        .callback((_, options: Record<string, unknown>) => {
          deadLetterOptions = options
        })
        .returns(async () => undefined)
      receiver
        .setup(r => r.subscribe(It.isAny(), It.isAny()))
        .callback(({ processMessage }) => {
          // Not awaited: the callback is held until the message is settled
          void processMessage(
            receivedMessage({ body: Buffer.from('not json') })
          )
        })
        .returns(() => ({ close: async () => undefined }))
      const sut = new AzureServiceBusTransport(configuration, client.object)
      prepare(sut)
      await sut.connect({ concurrency: 1 })
      await sut.start()
      result = await sut.readNextMessage()
    })

    it('should return nothing', () => {
      expect(result).toBeUndefined()
    })

    it('should dead-letter it with the parse error', () => {
      expect(
        fromFailureHeader(deadLetterOptions[FAILURE_HEADER] as string)
      ).toMatchObject({
        endpoint: 'orders',
        messageId: 'message-1',
        failedAttempts: 1
      })
    })
  })

  describe('when the transport is started again after it stops', () => {
    const firstReceiver = Mock.ofType<ServiceBusReceiver>()
    const secondReceiver = Mock.ofType<ServiceBusReceiver>()

    beforeAll(async () => {
      const client = Mock.ofType<ServiceBusClient>()
      const receivers = [firstReceiver, secondReceiver]
      receivers.forEach(receiver => {
        receiver
          .setup(r => r.subscribe(It.isAny(), It.isAny()))
          .returns(() => ({ close: async () => undefined }))
        receiver.setup(r => r.close()).returns(async () => undefined)
      })
      let created = 0
      client
        .setup(c => c.createReceiver(It.isAny(), It.isAny()))
        .returns(() => receivers[created++].object)
      const sut = new AzureServiceBusTransport(configuration, client.object)
      prepare(sut)
      await sut.connect({ concurrency: 1 })
      await sut.start()
      await sut.stop()
      await sut.start()
      await sut.stop()
      await sut.dispose()
    })

    it('should close the first receiver', () => {
      firstReceiver.verify(r => r.close(), Times.once())
    })

    it('should close the second receiver', () => {
      secondReceiver.verify(r => r.close(), Times.once())
    })
  })

  describe('when the transport stops while a read is waiting', () => {
    let result: unknown

    beforeAll(async () => {
      const { sut } = await startedTransport()
      const read = sut.readNextMessage()
      await sut.stop()
      result = await read
    })

    it('should release the read with nothing', () => {
      expect(result).toBeUndefined()
    })
  })

  describe('when a bus without message types lists what it sends', () => {
    const Handled = defineCommand('handled-command')()
    const Sent = defineEvent('sent-event')<{ at: Date }>()
    let bus: BusInstance
    let logger: IMock<Logger>
    let plan: ProvisioningPlan

    // A dry run doesn't connect to anything
    beforeAll(async () => {
      logger = Mock.ofType<Logger>()
      bus = Bus.configure()
        .withLogger(() => logger.object)
        .withTransport(new AzureServiceBusTransport(configuration))
        .withHandler(handlerFor(Handled, () => undefined))
        .withSentMessages(Sent)
        .build()
      ;[plan] = await bus.provision({ dryRun: true })
    })

    afterAll(async () => bus.dispose())

    it('should plan a topic for a message it only sends', () => {
      expect(
        plan.resources
          .filter(({ type }) => type === 'azure-service-bus-topic')
          .map(({ name }) => name)
      ).toEqual(expect.arrayContaining(['handled-command', 'sent-event']))
    })

    it('should allow the service to send it', () => {
      expect(JSON.stringify(plan.runtimePermissions)).toContain('sent-event')
    })

    it('should not warn about messages it does not know', () => {
      logger.verify(l => l.warn(It.isAny(), It.isAny()), Times.never())
      logger.verify(l => l.warn(It.isAny()), Times.never())
    })
  })
})
