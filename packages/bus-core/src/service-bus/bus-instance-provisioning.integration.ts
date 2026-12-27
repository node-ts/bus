import { MessageTypes } from '@node-ts/bus-messages'
import { It, Mock, Times } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { DelayedDeliveryNotSupported } from '../outgoing-message'
import { ProvisioningPlan, ResourcesNotProvisioned } from '../provisioning'
import { MessageTypesMissing } from '../serialization'
import { messageTypesFor, testMessageTypes } from '../test'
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
import { InvalidOperation } from './error'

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
 * A workflow state class from another copy of @node-ts/bus-core, which isn't an `instanceof` this one's
 */
const OtherCopyWorkflowState = (() => {
  abstract class WorkflowState {
    abstract readonly $name: string
  }
  return class OtherCopyWorkflowState extends WorkflowState {
    $name = 'other-copy-workflow-state'
  }
})()

/**
 * An in-memory queue that records how it's connected, provisioned and initialized, in order
 */
class ProvisioningQueue extends InMemoryQueue {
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
        [TestWorkflowState.NAME]: 'workflow-state',
        'other-copy-workflow-state': 'other-copy-workflow-state'
      },
      types: {
        ...messageTypesFor(TestEvent).types,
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
        messageNames: [TestEvent.NAME],
        sendsAnyMessage: false
      })
    })
  })

  describe('when a send-only bus without message types is provisioned', () => {
    let sut: BusInstance
    const logger = Mock.ofType<Logger>()

    beforeAll(async () => {
      sut = Bus.configure()
        .withLogger(() => logger.object)
        .withTransport(new ProvisioningQueue())
        .asSendOnly()
        .build()
      await sut.provision({ dryRun: true })
    })

    afterAll(async () => sut.dispose())

    it('should warn that it provisions nothing to send to', () => {
      logger.verify(
        l =>
          l.warn(
            It.is((message: string) => message.includes('withMessageTypes()'))
          ),
        Times.once()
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

  describe('when a send-only bus is provisioned', () => {
    const warning =
      'The send-only bus has no message types, so no topic or exchange is provisioned for what it sends, and its runtime permissions allow sending nothing. Pass the message types it sends to withMessageTypes().'

    it.each<[string, MessageTypes[], Times]>([
      ['warn when it has no message types', [], Times.once()],
      ['not warn when it has message types', [testMessageTypes], Times.never()]
    ])('should %s', async (_, messageTypes, times) => {
      const logger = Mock.ofType<Logger>()
      const sut = Bus.configure()
        .withLogger(() => logger.object)
        .withMessageTypes(...messageTypes)
        .withTransport(new ProvisioningQueue())
        .asSendOnly()
        .build()
      await sut.provision()
      await sut.dispose()
      logger.verify(l => l.warn(warning), times)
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
