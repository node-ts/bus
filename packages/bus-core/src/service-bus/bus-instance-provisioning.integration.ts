import {
  defineCommand,
  defineEvent,
  Event,
  MessageTypes
} from '@node-ts/bus-messages'
import { It, Mock } from 'typemoq'
import {
  handlerFor,
  MessageNameInherited,
  MessageNameMissing
} from '../handler'
import { Logger } from '../logger'
import { DelayedDeliveryNotSupported } from '../outgoing-message'
import {
  MessageTopicVerificationNotSupported,
  ProvisioningPlan,
  ResourcesNotProvisioned
} from '../provisioning'
import { MessageTypesMissing } from '../serialization'
import { messageTypesFor, testMessageTypes } from '../test'
import { TestCommand } from '../test/test-command'
import { TestEvent } from '../test/test-event'
import {
  InMemoryQueue,
  TransportConnectionOptions,
  TransportInitializationOptions,
  TransportProvisionOptions
} from '../transport'
import {
  InMemoryPersistence,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  Workflow,
  WorkflowConfigurationFailed,
  WorkflowMapper
} from '../workflow'
import {
  testFunctionWorkflow,
  TestFunctionWorkflowState
} from '../workflow/test/test-function-workflow'
import { TestWorkflowState } from '../workflow/test/test-workflow-state'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { BusAlreadyInitialized, InvalidOperation } from './error'

/**
 * A workflow whose configureWorkflow() throws, so registering it fails
 */
class UnconfigurableWorkflow extends Workflow<TestWorkflowState> {
  configureWorkflow(
    _mapper: WorkflowMapper<TestWorkflowState, UnconfigurableWorkflow>
  ): void {
    throw new Error('UnconfigurableWorkflow failed to configure')
  }
}

/**
 * A workflow state class from another copy of @node-ts/bus-core, which isn't an `instanceof` this one's. Its base class
 * has no name, as when that copy is minified.
 */
const OtherCopyWorkflowState = (() => {
  let otherCopy!: typeof import('../workflow')
  jest.isolateModules(() => {
    otherCopy = jest.requireActual<typeof import('../workflow')>('../workflow')
  })
  Object.defineProperty(otherCopy.WorkflowState, 'name', { value: '' })
  return class extends otherCopy.WorkflowState {
    $name = 'other-copy-workflow-state'
  }
})()

/**
 * An event whose base class has the same name as the bus' `WorkflowState`, as a minifier can give any class
 */
const SameNameEvent = (() => {
  abstract class WorkflowState extends Event {}
  return class extends WorkflowState {
    static readonly NAME = '@node-ts/bus-core/same-name-event'
    readonly $name = '@node-ts/bus-core/same-name-event'
    $version = 0
  }
})()

/**
 * An in-memory queue that records how it's connected, provisioned and initialized, in order
 */
class ProvisioningQueue extends InMemoryQueue {
  readonly hasMessageTopics: boolean = true
  readonly calls: string[] = []
  connectionOptions: TransportConnectionOptions | undefined
  provisionOptions: TransportProvisionOptions | undefined
  initializationOptions: TransportInitializationOptions | undefined
  missingResources: string[] = []

  async connect(options: TransportConnectionOptions): Promise<void> {
    this.calls.push('transport.connect')
    this.connectionOptions = options
  }

  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    this.calls.push(`transport.provision${options.dryRun ? ' (dry run)' : ''}`)
    this.provisionOptions = options
    return {
      adapter: 'ProvisioningQueue',
      resources: options.messageNames.map(name => ({ type: 'topic', name }))
    }
  }

  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.calls.push('transport.initialize')
    this.initializationOptions = options
    if (options.verifyResources && this.missingResources.length) {
      throw new ResourcesNotProvisioned(
        'ProvisioningQueue',
        this.missingResources
      )
    }
    await super.initialize(options)
  }
}

/**
 * An in-memory persistence that records how it's provisioned and initialized, into its queue's calls
 */
class ProvisioningPersistence extends InMemoryPersistence {
  provisionOptions: PersistenceProvisionOptions | undefined
  initializationOptions: PersistenceInitializationOptions | undefined

  constructor(private readonly calls: string[]) {
    super()
  }

  async provision(
    options: PersistenceProvisionOptions
  ): Promise<ProvisioningPlan> {
    this.calls.push(
      `persistence.provision${options.dryRun ? ' (dry run)' : ''}`
    )
    this.provisionOptions = options
    return {
      adapter: 'ProvisioningPersistence',
      resources: options.workflows.map(({ workflowStateType }) => ({
        type: 'table',
        name: new workflowStateType().$name
      }))
    }
  }

  async initialize(options: PersistenceInitializationOptions): Promise<void> {
    this.calls.push('persistence.initialize')
    this.initializationOptions = options
    await super.initialize(options)
  }
}

/**
 * Creates a persistence that only stores workflow state, not messages to send later
 */
const workflowOnlyPersistence = (calls: string[]): ProvisioningPersistence => {
  const persistence = new ProvisioningPersistence(calls)
  Object.defineProperty(persistence, 'storeOutgoingMessages', {
    value: undefined
  })
  return persistence
}

describe('BusInstance provisioning', () => {
  let transport: ProvisioningQueue
  let persistence: ProvisioningPersistence

  const configure = (): BusConfiguration => {
    transport = new ProvisioningQueue()
    persistence = new ProvisioningPersistence(transport.calls)
    return Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withMessageTypes(testMessageTypes)
      .withTransport(transport)
      .withPersistence(persistence)
      .withHandler(handlerFor(TestEvent, () => undefined))
      .withWorkflow(testFunctionWorkflow)
  }

  describe('when the bus is initialized without auto provisioning', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().build()
      await sut.initialize()
    })

    afterAll(async () => sut.dispose())

    it('should provision nothing', () => {
      expect(transport.calls).toEqual([
        'persistence.initialize',
        'transport.connect',
        'transport.initialize'
      ])
    })

    it('should ask the transport to verify its resources', () => {
      expect(transport.initializationOptions).toMatchObject({
        verifyResources: true,
        autoProvision: false,
        sendOnly: false
      })
    })

    it('should ask the persistence to verify the storage of each workflow', () => {
      expect(persistence.initializationOptions?.verifyResources).toEqual(true)
      expect(
        persistence.initializationOptions?.workflows.map(
          w => w.workflowStateType
        )
      ).toEqual([TestFunctionWorkflowState])
    })

    it('should tell the persistence the bus has no outbox', () => {
      expect(persistence.initializationOptions?.outbox).toEqual(false)
    })

    it('should pass the transport every message handled, without the state of its workflows', () => {
      const { handledMessageNames } = transport.initializationOptions!
      expect(handledMessageNames).toContain(TestEvent.NAME)
      expect(handledMessageNames).not.toContain(TestFunctionWorkflowState.NAME)
    })
  })

  describe('when the bus is configured with withOutbox()', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().withOutbox().build()
      await sut.initialize()
    })

    afterAll(async () => sut.dispose())

    it('should tell the persistence, so it can check it supports transactions', () => {
      expect(persistence.initializationOptions?.outbox).toEqual(true)
    })
  })

  describe('when a resource is missing', () => {
    let sut: BusInstance
    let error: unknown

    beforeAll(async () => {
      sut = configure().build()
      transport.missingResources = ['queue orders']
      error = await sut.initialize().catch((e: unknown) => e)
    })

    afterAll(async () => sut.dispose())

    it('should fail to initialize, naming what is missing and the fix', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).message).toContain(
        'queue orders'
      )
      expect((error as ResourcesNotProvisioned).help).toContain('bus provision')
    })
  })

  describe('when the bus is configured with withResourceVerification(false)', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().withResourceVerification(false).build()
      transport.missingResources = ['queue orders']
      await sut.initialize()
    })

    afterAll(async () => sut.dispose())

    it('should not ask the adapters to verify their resources', () => {
      expect(transport.initializationOptions?.verifyResources).toEqual(false)
      expect(persistence.initializationOptions?.verifyResources).toEqual(false)
    })
  })

  describe('when the bus is configured with withResourceVerification({ sentMessages: true })', () => {
    const SentEvent = defineEvent('@node-ts/bus-core/sent-event')()

    /**
     * A queue that says which messages have no topic
     */
    class VerifyingQueue extends ProvisioningQueue {
      checkedMessageNames: string[] | undefined
      messagesWithoutTopic: string[] = []

      async findMissingMessageTopics(
        messageNames: string[]
      ): Promise<string[]> {
        this.checkedMessageNames = messageNames
        return messageNames
          .filter(name => this.messagesWithoutTopic.includes(name))
          .map(name => `topic ${name}`)
      }
    }

    const configureSender = (queue: InMemoryQueue) =>
      Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(queue)
        .withSentMessages(SentEvent)
        .withResourceVerification({ sentMessages: true })

    // JavaScript can pass any value
    it.each([
      [undefined, false, false],
      [null, false, false],
      [0, false, false],
      [false, false, false],
      [true, true, false],
      [{ sentMessages: true }, true, true]
    ])(
      'should, for withResourceVerification(%j), check resources: %s, and topics of sent messages: %s',
      async (value, checksResources, checksMessageTopics) => {
        const queue = new VerifyingQueue()
        const sut = configureSender(queue)
          .withResourceVerification(value as boolean)
          .build()
        await sut.initialize()
        await sut.dispose()

        expect(queue.initializationOptions?.verifyResources).toEqual(
          checksResources
        )
        expect(queue.checkedMessageNames !== undefined).toEqual(
          checksMessageTopics
        )
      }
    )

    it('should not initialize without the topic of a message it sends, naming it', async () => {
      const queue = new VerifyingQueue()
      const sut = configureSender(queue).asSendOnly().build()
      await sut.provision()
      queue.messagesWithoutTopic = [SentEvent.NAME]
      const error: unknown = await sut.initialize().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error).toMatchObject({
        adapterName: 'VerifyingQueue',
        missingResources: [`topic ${SentEvent.NAME}`]
      })
      await sut.dispose()
    })

    it('should check every message that has a topic provisioned, and say so as it provisions', async () => {
      const queue = new VerifyingQueue()
      const sut = configureSender(queue)
        .withMessageTypes(testMessageTypes)
        .withHandler(handlerFor(TestEvent, () => undefined))
        .build()
      await sut.provision()
      await sut.initialize()
      expect(queue.provisionOptions?.verifyMessageTopics).toEqual(true)
      expect(queue.checkedMessageNames).toEqual(
        queue.provisionOptions?.messageNames
      )
      await sut.dispose()
    })

    it('should not check them when the bus has just provisioned them', async () => {
      const queue = new VerifyingQueue()
      const sut = configureSender(queue).withAutoProvision().build()
      await sut.initialize()
      expect(queue.checkedMessageNames).toBeUndefined()
      await sut.dispose()
    })

    it('should not initialize on a transport that has topics but cannot check them', async () => {
      const sut = configureSender(new ProvisioningQueue()).build()
      await expect(sut.initialize()).rejects.toThrow(
        MessageTopicVerificationNotSupported
      )
      await sut.dispose()
    })

    it('should initialize on a transport without topics', async () => {
      const sut = configureSender(new InMemoryQueue()).build()
      await expect(sut.initialize()).resolves.toBeUndefined()
      await sut.dispose()
    })
  })

  describe('when the bus is configured with withAutoProvision()', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().withAutoProvision().build()
      await sut.initialize()
    })

    afterAll(async () => sut.dispose())

    it('should provision before initializing, connecting the transport once', () => {
      expect(transport.calls).toEqual([
        'persistence.provision',
        'transport.connect',
        'transport.provision',
        'persistence.initialize',
        'transport.initialize'
      ])
    })

    it('should not verify what it has just provisioned', () => {
      expect(transport.initializationOptions).toMatchObject({
        verifyResources: false,
        autoProvision: true
      })
      expect(persistence.initializationOptions?.verifyResources).toEqual(false)
    })

    it('should provision the storage of each workflow', () => {
      expect(
        persistence.provisionOptions?.workflows.map(w => w.workflowStateType)
      ).toEqual([TestFunctionWorkflowState])
    })
  })

  describe('when the bus is provisioned', () => {
    let sut: BusInstance
    let plans: ProvisioningPlan[]

    beforeAll(async () => {
      sut = configure().build()
      plans = await sut.provision()
    })

    afterAll(async () => sut.dispose())

    it('should return the plan of each adapter', () => {
      expect(plans.map(plan => plan.adapter)).toEqual([
        'ProvisioningPersistence',
        'ProvisioningQueue'
      ])
    })

    it('should provision the workflows and handled messages', () => {
      expect(plans[0].resources).toEqual([
        { type: 'table', name: TestFunctionWorkflowState.NAME }
      ])
      expect(transport.provisionOptions?.messageNames).toContain(TestEvent.NAME)
    })

    it('should not initialize the bus', () => {
      expect(transport.calls).not.toContain('transport.initialize')
      expect(transport.calls).not.toContain('persistence.initialize')
    })

    describe('and then initialized', () => {
      beforeAll(async () => sut.initialize())

      it('should connect the transport only once', () => {
        expect(
          transport.calls.filter(call => call === 'transport.connect')
        ).toHaveLength(1)
      })

      it('should still verify the resources', () => {
        expect(transport.initializationOptions?.verifyResources).toEqual(true)
      })
    })
  })

  describe('when a dry run is provisioned', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().build()
      await sut.provision({ dryRun: true })
    })

    afterAll(async () => sut.dispose())

    it('should not connect the transport', () => {
      expect(transport.calls).toEqual([
        'persistence.provision (dry run)',
        'transport.provision (dry run)'
      ])
    })
  })

  describe('when a send-only bus is provisioned', () => {
    let sut: BusInstance
    const sendOnlyMessageTypes: MessageTypes = {
      messages: {
        ...messageTypesFor(TestEvent).messages,
        [SameNameEvent.NAME]: 'same-name-event',
        [TestWorkflowState.NAME]: 'workflow-state',
        'other-copy-workflow-state': 'other-copy-workflow-state'
      },
      types: {
        ...messageTypesFor(TestEvent).types,
        'same-name-event': { class: SameNameEvent, fields: {} },
        'workflow-state': { class: TestWorkflowState, fields: {} },
        'other-copy-workflow-state': {
          class: OtherCopyWorkflowState,
          fields: {}
        }
      }
    }

    beforeAll(async () => {
      transport = new ProvisioningQueue()
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withMessageTypes(sendOnlyMessageTypes)
        .withTransport(transport)
        .asSendOnly()
        .build()
      await sut.provision()
    })

    afterAll(async () => sut.dispose())

    it('should provision a topic for each message type, but not workflow state, from any copy of bus-core', () => {
      expect(transport.provisionOptions).toMatchObject({
        sendOnly: true,
        messageNames: [TestEvent.NAME, SameNameEvent.NAME],
        sendsAnyMessage: false
      })
    })
  })

  describe('when the bus lists what it sends with withSentMessages()', () => {
    const SentCommand = defineCommand('@node-ts/bus-core/sent-command')()

    it('should provision a class and a definition once each, with what it handles', async () => {
      const sut = configure()
        .withSentMessages(TestCommand, SentCommand)
        .withSentMessages(SentCommand, TestEvent)
        .build()
      await sut.provision()
      const { messageNames } = transport.provisionOptions!
      expect(messageNames).toEqual([...new Set(messageNames)])
      expect(messageNames).toEqual(
        expect.arrayContaining([
          TestEvent.NAME,
          TestCommand.NAME,
          SentCommand.NAME
        ])
      )
      await sut.dispose()
    })

    it('should provision them on a send-only bus without message types', async () => {
      transport = new ProvisioningQueue()
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withSentMessages(TestCommand, SentCommand)
        .asSendOnly()
        .build()
      await sut.provision()
      expect(transport.provisionOptions?.messageNames).toEqual([
        TestCommand.NAME,
        SentCommand.NAME
      ])
      await sut.dispose()
    })

    it('should not subscribe to them', async () => {
      const sut = configure().withSentMessages(SentCommand).build()
      await sut.provision()
      expect(transport.provisionOptions?.handledMessageNames).not.toContain(
        SentCommand.NAME
      )
      await sut.dispose()
    })

    it('should throw for a message without a NAME of its own', () => {
      class InheritsName extends TestCommand {}
      const withoutName = undefined as unknown as typeof TestCommand
      expect(() => Bus.configure().withSentMessages(InheritsName)).toThrow(
        MessageNameInherited
      )
      expect(() => Bus.configure().withSentMessages(withoutName)).toThrow(
        MessageNameMissing
      )
    })

    it('should throw once the bus is built', async () => {
      const configuration = Bus.configure().withLogger(
        () => Mock.ofType<Logger>().object
      )
      const sut = configuration.build()
      expect(() => configuration.withSentMessages(SentCommand)).toThrow(
        BusAlreadyInitialized
      )
      await sut.dispose()
    })
  })

  describe('when the bus is not told what it sends', () => {
    /**
     * Counts the warnings about it while a bus with no message types is provisioned
     */
    const countWarnings = async (
      complete: (configuration: BusConfiguration) => BusConfiguration,
      run = async (bus: BusInstance): Promise<unknown> =>
        bus.provision({ dryRun: true }),
      queue: InMemoryQueue = new ProvisioningQueue()
    ): Promise<number> => {
      const warnings: string[] = []
      const logger = Mock.ofType<Logger>()
      logger
        .setup(l => l.warn(It.isAnyString(), It.isAny()))
        .callback((message: string) => warnings.push(message))
      const sut = complete(
        Bus.configure()
          .withLogger(() => logger.object)
          .withTransport(queue)
      ).build()
      await run(sut)
      await sut.dispose()
      return warnings.filter(warning => warning.includes('withSentMessages()'))
        .length
    }
    const testEventHandler = handlerFor(TestEvent, () => undefined)

    it('should warn on a receiving bus', async () => {
      expect(await countWarnings(c => c.withHandler(testEventHandler))).toEqual(
        1
      )
    })

    it('should warn on a send-only bus', async () => {
      expect(await countWarnings(c => c.asSendOnly())).toEqual(1)
    })

    it('should not warn with message types', async () => {
      expect(
        await countWarnings(c =>
          c.withMessageTypes(testMessageTypes).withHandler(testEventHandler)
        )
      ).toEqual(0)
    })

    it('should not warn once withSentMessages() says it sends nothing else', async () => {
      expect(
        await countWarnings(c =>
          c.withHandler(testEventHandler).withSentMessages()
        )
      ).toEqual(0)
    })

    it('should not warn on a scheduler', async () => {
      expect(await countWarnings(c => c.asScheduler())).toEqual(0)
    })

    it('should not warn with withAutoProvision(), which creates topics as messages are sent', async () => {
      expect(
        await countWarnings(
          c => c.asSendOnly().withAutoProvision(),
          async bus => bus.initialize()
        )
      ).toEqual(0)
    })

    it('should not warn when the transport has no topic per message', async () => {
      class TopiclessQueue extends ProvisioningQueue {
        readonly hasMessageTopics = false
      }
      expect(
        await countWarnings(
          c => c.asSendOnly(),
          undefined,
          new TopiclessQueue()
        )
      ).toEqual(0)
    })
  })

  describe('when asked which messages it provisions', () => {
    const SentCommand = defineCommand('@node-ts/bus-core/sent-command')()

    it('should name those that provision() creates a topic for, without connecting', async () => {
      const sut = configure().withSentMessages(SentCommand).build()
      const names = await sut.getProvisionedMessageNames()
      expect(names).toEqual(
        expect.arrayContaining([TestEvent.NAME, SentCommand.NAME])
      )
      expect(transport.calls).toEqual([])

      await sut.provision()
      expect(names).toEqual(transport.provisionOptions?.messageNames)
      await sut.dispose()
    })

    it('should not name any when they are created as they are sent', async () => {
      const sut = configure().withAutoProvision().build()
      expect(await sut.getProvisionedMessageNames()).toBeUndefined()
      await sut.dispose()
    })

    it('should not name any on a scheduler, which can send any message', async () => {
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(new ProvisioningQueue())
        .withPersistence(new InMemoryPersistence())
        .asScheduler()
        .build()
      expect(await sut.getProvisionedMessageNames()).toBeUndefined()
      await sut.dispose()
    })

    it('should not name any on a transport without a topic for each message', async () => {
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(handlerFor(SentCommand, () => undefined))
        .build()
      expect(await sut.getProvisionedMessageNames()).toBeUndefined()
      await sut.dispose()
    })

    it('should reject once the bus is disposed', async () => {
      const sut = configure().build()
      await sut.dispose()
      await expect(sut.getProvisionedMessageNames()).rejects.toBeInstanceOf(
        InvalidOperation
      )
    })
  })

  describe('when a scheduler is provisioned', () => {
    let sut: BusInstance

    beforeAll(async () => {
      transport = new ProvisioningQueue()
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withPersistence(new InMemoryPersistence())
        .asScheduler()
        .build()
      await sut.provision({ dryRun: true })
    })

    afterAll(async () => sut.dispose())

    it('should tell the transport it may send any message', () => {
      expect(transport.provisionOptions).toMatchObject({
        sendOnly: true,
        sendsAnyMessage: true
      })
    })
  })

  describe('when registering the workflows fails', () => {
    let sut: BusInstance
    let provisionError: unknown
    let initializeError: unknown

    beforeAll(async () => {
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withMessageTypes(testMessageTypes)
        .withTransport(new ProvisioningQueue())
        .withWorkflow(UnconfigurableWorkflow)
        .build()
      provisionError = await sut.provision().catch((e: unknown) => e)
      initializeError = await sut.initialize().catch((e: unknown) => e)
    })

    afterAll(async () => sut.dispose())

    it('should fail provisioning', () => {
      expect(provisionError).toBeInstanceOf(WorkflowConfigurationFailed)
      expect((provisionError as WorkflowConfigurationFailed).cause).toEqual(
        new Error('UnconfigurableWorkflow failed to configure')
      )
    })

    it('should fail initializing with the same error, rather than skip registering', () => {
      expect(initializeError).toBe(provisionError)
    })
  })

  describe('when the bus is configured with a concurrency', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().withConcurrency(7).build()
      await sut.provision()
    })

    afterAll(async () => sut.dispose())

    it('should pass it to the transport when connecting', () => {
      expect(transport.connectionOptions).toEqual({ concurrency: 7 })
    })
  })

  describe('when the persistence is only needed for some of what it stores', () => {
    const provisionAndInitialize = async (
      persistenceFor: (calls: string[]) => ProvisioningPersistence,
      withWorkflow: boolean
    ): Promise<string[]> => {
      const queue = new ProvisioningQueue()
      const configuration = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withMessageTypes(testMessageTypes)
        .withTransport(queue)
        .withPersistence(persistenceFor(queue.calls))
        .withHandler(handlerFor(TestEvent, () => undefined))
      if (withWorkflow) {
        configuration.withWorkflow(testFunctionWorkflow)
      }
      const sut = configuration.build()
      await sut.provision()
      await sut.initialize()
      await sut.dispose()
      return queue.calls.filter(call => call.startsWith('persistence.'))
    }

    it('should provision and initialize it for its workflows', async () => {
      expect(
        await provisionAndInitialize(workflowOnlyPersistence, true)
      ).toEqual(['persistence.provision', 'persistence.initialize'])
    })

    it('should provision and initialize it for the messages it stores', async () => {
      expect(
        await provisionAndInitialize(
          calls => new ProvisioningPersistence(calls),
          false
        )
      ).toEqual(['persistence.provision', 'persistence.initialize'])
    })

    it('should leave it alone when the bus stores nothing in it', async () => {
      expect(
        await provisionAndInitialize(workflowOnlyPersistence, false)
      ).toEqual([])
    })
  })

  describe('when a handled message has no message type', () => {
    let sut: BusInstance

    beforeAll(async () => {
      transport = new ProvisioningQueue()
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withHandler(handlerFor(TestEvent, () => undefined))
        .build()
      await sut.provision()
    })

    afterAll(async () => sut.dispose())

    it('should still provision it', () => {
      expect(transport.provisionOptions?.messageNames).toEqual([TestEvent.NAME])
    })
  })

  describe('when a bus with withAutoProvision() is not configured correctly', () => {
    let sut: BusInstance

    afterEach(async () => sut.dispose())

    it('should fail for missing message types before anything is connected or provisioned', async () => {
      transport = new ProvisioningQueue()
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withPersistence(new ProvisioningPersistence(transport.calls))
        .withMessageTypes()
        .withHandler(handlerFor(TestEvent, () => undefined))
        .withAutoProvision()
        .build()
      await expect(sut.initialize()).rejects.toBeInstanceOf(MessageTypesMissing)
      expect(transport.calls).toEqual([])
    })

    it('should fail for a scheduler that cannot dispatch before anything is connected or provisioned', async () => {
      transport = new ProvisioningQueue()
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(transport)
        .withPersistence(workflowOnlyPersistence(transport.calls))
        .asScheduler()
        .withAutoProvision()
        .build()
      await expect(sut.initialize()).rejects.toBeInstanceOf(
        DelayedDeliveryNotSupported
      )
      expect(transport.calls).toEqual([])
    })
  })

  describe('when a bus that only sends is initialized', () => {
    it.each<[string, (configuration: BusConfiguration) => BusConfiguration]>([
      ['a send-only bus', c => c.asSendOnly()],
      ['a scheduler', c => c.asScheduler()]
    ])(
      'should tell the transport %s has no queue to check',
      async (_, configureRole) => {
        const queue = new ProvisioningQueue()
        const sut = configureRole(
          Bus.configure()
            .withLogger(() => Mock.ofType<Logger>().object)
            .withMessageTypes(testMessageTypes)
            .withTransport(queue)
            .withPersistence(new InMemoryPersistence())
        ).build()
        await sut.initialize()
        await sut.dispose()
        expect(queue.initializationOptions).toMatchObject({
          sendOnly: true,
          verifyResources: true
        })
      }
    )
  })

  describe('when the bus is initialized twice', () => {
    let sut: BusInstance
    let callsOnce: string[]
    let error: unknown

    beforeAll(async () => {
      sut = configure().build()
      await sut.initialize()
      callsOnce = [...transport.calls]
      error = await sut.initialize().catch((e: unknown) => e)
    })

    afterAll(async () => sut.dispose())

    it('should throw InvalidOperation, without initializing anything again', () => {
      expect(error).toBeInstanceOf(InvalidOperation)
      expect(transport.calls).toEqual(callsOnce)
    })
  })

  describe('when initializing fails and what was missing is then provisioned', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure().build()
      transport.missingResources = ['queue orders']
      await sut.initialize().catch(() => undefined)
      transport.missingResources = []
      await sut.initialize()
    })

    afterAll(async () => sut.dispose())

    it('should initialize, without connecting again', () => {
      expect(transport.calls).toEqual([
        'persistence.initialize',
        'transport.connect',
        'transport.initialize',
        'persistence.initialize',
        'transport.initialize'
      ])
    })
  })

  describe('when the bus is provisioned twice at once', () => {
    let sut: BusInstance
    let plans: ProvisioningPlan[][]

    beforeAll(async () => {
      sut = configure().build()
      plans = await Promise.all([
        sut.provision({ dryRun: true }),
        sut.provision({ dryRun: true })
      ])
    })

    afterAll(async () => sut.dispose())

    it('should register the workflows once, and plan the same both times', () => {
      expect(plans[0][0].resources).toEqual([
        { type: 'table', name: TestFunctionWorkflowState.NAME }
      ])
      expect(plans[1]).toEqual(plans[0])
    })
  })
})
