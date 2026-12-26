import { Mock } from 'typemoq'
import { ContainerAdapter } from '../container'
import { ContainerRegistrationsMissing } from '../error'
import { Handler, handlerFor } from '../handler'
import { Logger } from '../logger'
import { ProvisioningPlan, PruningPlan } from '../provisioning'
import { Receiver } from '../receiver'
import { TestCommand, TestEvent, TestEvent2, testMessageTypes } from '../test'
import { InMemoryQueue } from '../transport'
import { ClassConstructor } from '../util'
import { InMemoryPersistence, Workflow, WorkflowMapper } from '../workflow'
import { testFunctionWorkflow } from '../workflow/test/test-function-workflow'
import { TestWorkflowState } from '../workflow/test/test-workflow-state'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

class EventHandler implements Handler<TestEvent> {
  get messageType() {
    return TestEvent
  }

  handle(): void {}
}

class CustomEventHandler {
  handle(): void {}
}

class EventWorkflow extends Workflow<TestWorkflowState> {
  configureWorkflow(
    mapper: WorkflowMapper<TestWorkflowState, EventWorkflow>
  ): void {
    mapper.withState(TestWorkflowState).startedBy(TestEvent2, 'start')
  }

  async start(): Promise<Partial<TestWorkflowState>> {
    return {}
  }
}

/**
 * Records everything the bus opens or creates, in order
 */
class RecordingQueue extends InMemoryQueue {
  constructor(private readonly calls: string[]) {
    super()
  }

  async connect(): Promise<void> {
    this.calls.push('transport.connect')
  }

  async provision(): Promise<ProvisioningPlan> {
    this.calls.push('transport.provision')
    return { adapter: 'RecordingQueue', resources: [] }
  }

  async prune(): Promise<PruningPlan> {
    this.calls.push('transport.prune')
    return {
      adapter: 'RecordingQueue',
      resources: [],
      removed: [],
      failed: [],
      notFound: []
    }
  }
}

class RecordingPersistence extends InMemoryPersistence {
  constructor(private readonly calls: string[]) {
    super()
  }

  async initialize(): Promise<void> {
    this.calls.push('persistence.initialize')
  }
}

/**
 * A container that knows the classes in `registered`, and records those it's asked for
 */
class TestContainer implements ContainerAdapter {
  readonly checked: string[] = []
  readonly resolved: string[] = []

  constructor(readonly registered: Set<unknown> = new Set()) {}

  get<T>(type: ClassConstructor<T>): T {
    this.resolved.push(type.name)
    return new type()
  }

  isRegistered(type: ClassConstructor<unknown>): boolean {
    this.checked.push(type.name)
    return this.registered.has(type)
  }
}

const errorFrom = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work
  } catch (error) {
    return error
  }
  return undefined
}

describe('BusInstance container registrations', () => {
  let calls: string[]
  let bus: BusInstance

  const configure = (container: ContainerAdapter): BusConfiguration => {
    calls = []
    return Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withMessageTypes(testMessageTypes)
      .withTransport(new RecordingQueue(calls))
      .withPersistence(new RecordingPersistence(calls))
      .withContainer(container)
      .withHandler(EventHandler)
      .withHandler(handlerFor(TestCommand, () => undefined))
      .withCustomHandler(CustomEventHandler, { resolveWith: () => false })
      .withWorkflow(EventWorkflow)
      .withWorkflow(testFunctionWorkflow)
  }

  afterEach(async () => bus.dispose())

  describe('when the container can resolve every class', () => {
    const container = new TestContainer(
      new Set([EventHandler, CustomEventHandler, EventWorkflow])
    )

    beforeAll(async () => {
      bus = configure(container).build()
      await bus.initialize()
    })

    it('should initialize, having checked each class without resolving it', () => {
      expect(container.checked.sort()).toEqual([
        'CustomEventHandler',
        'EventHandler',
        'EventWorkflow'
      ])
      expect(container.resolved).toEqual([])
      expect(calls).toContain('transport.connect')
    })
  })

  describe('when the container cannot resolve some classes', () => {
    const container = new TestContainer()
    let error: unknown
    let callsWhenFailed: string[]
    let retryError: unknown

    beforeAll(async () => {
      bus = configure(container).withAutoProvision().build()
      error = await errorFrom(bus.initialize())
      callsWhenFailed = [...calls]

      container.registered
        .add(EventHandler)
        .add(CustomEventHandler)
        .add(EventWorkflow)
      retryError = await errorFrom(bus.initialize())
    })

    it('should throw ContainerRegistrationsMissing listing every class, with the fix', () => {
      expect(error).toBeInstanceOf(ContainerRegistrationsMissing)
      const { classNames, message, help } =
        error as ContainerRegistrationsMissing
      expect([...classNames].sort()).toEqual([
        'CustomEventHandler',
        'EventHandler',
        'EventWorkflow'
      ])
      classNames.forEach(className => expect(message).toContain(className))
      expect(help).toContain('Register each of them with your container')
    })

    it('should fail before anything is provisioned or connected', () => {
      expect(callsWhenFailed).toEqual([])
    })

    it('should initialize once they are registered', () => {
      expect(retryError).toBeUndefined()
      expect(calls).toContain('transport.connect')
    })
  })

  describe('when the container checks asynchronously', () => {
    let error: unknown

    beforeAll(async () => {
      bus = configure({
        get: type => new type(),
        isRegistered: async type => type !== EventWorkflow
      }).build()
      error = await errorFrom(bus.initialize())
    })

    it('should await each check', () => {
      expect((error as ContainerRegistrationsMissing).classNames).toEqual([
        'EventWorkflow'
      ])
    })
  })

  describe('when checking a class fails', () => {
    const cause = new Error('Container is closed')
    let error: unknown

    beforeAll(async () => {
      bus = configure({
        get: type => new type(),
        isRegistered: type => {
          if (type === EventHandler) {
            throw cause
          }
          return type === EventWorkflow
            ? Promise.reject(new Error('Late'))
            : false
        }
      }).build()
      error = await errorFrom(bus.initialize())
    })

    it('should list the class with the reason, along with every other class', () => {
      expect(error).toBeInstanceOf(ContainerRegistrationsMissing)
      const { classNames, message } = error as ContainerRegistrationsMissing
      expect([...classNames].sort()).toEqual([
        'CustomEventHandler',
        'EventHandler',
        'EventWorkflow'
      ])
      expect(message).toContain(
        'EventHandler (isRegistered() threw: Container is closed)'
      )
      expect(message).toContain('EventWorkflow (isRegistered() threw: Late)')
    })

    it('should keep the first error as its cause', () => {
      expect((error as ContainerRegistrationsMissing).cause).toBe(cause)
    })
  })

  describe('when checking a class throws a value that cannot be converted to a string', () => {
    const cause: unknown = Object.assign(Object.create(null), {
      code: 'CLOSED'
    })
    let error: unknown

    beforeAll(async () => {
      bus = configure({
        get: type => new type(),
        isRegistered: type => {
          if (type === EventHandler) {
            throw cause
          }
          return true
        }
      }).build()
      error = await errorFrom(bus.initialize())
    })

    it('should still name the class and what was thrown', () => {
      expect(error).toBeInstanceOf(ContainerRegistrationsMissing)
      const missing = error as ContainerRegistrationsMissing
      expect(missing.classNames).toEqual(['EventHandler'])
      expect(missing.message).toContain('CLOSED')
      expect(missing.cause).toBe(cause)
    })
  })

  describe('when the adapter has no isRegistered', () => {
    beforeAll(async () => {
      bus = configure({ get: type => new type() }).build()
      await bus.initialize()
    })

    it('should initialize without checking', () => {
      expect(calls).toContain('transport.connect')
    })
  })

  describe('when the bus has a receiver', () => {
    let error: unknown

    beforeAll(async () => {
      bus = configure(new TestContainer())
        .withReceiver(Mock.ofType<Receiver>().object)
        .build()
      error = await errorFrom(bus.initialize())
    })

    it('should check, since it resolves the same classes', () => {
      expect(error).toBeInstanceOf(ContainerRegistrationsMissing)
    })
  })

  describe('when the bus is send-only', () => {
    const container = new TestContainer()

    beforeAll(async () => {
      bus = configure(container).asSendOnly().build()
      await bus.initialize()
    })

    it('should initialize without checking, since it handles nothing', () => {
      expect(container.checked).toEqual([])
    })
  })

  describe('when the bus is only provisioned', () => {
    const container = new TestContainer()

    beforeAll(async () => {
      bus = configure(container).build()
      await bus.provision()
    })

    it('should not use the container', () => {
      expect(calls).toContain('transport.provision')
      expect(container.checked).toEqual([])
      expect(container.resolved).toEqual([])
    })
  })

  describe('when the bus is only pruned', () => {
    const container = new TestContainer()

    beforeAll(async () => {
      bus = configure(container).build()
      // The custom handler has no topic, which pruning refuses by default
      await bus.prune({ apply: true, allowCustomHandlersWithoutTopic: true })
    })

    it('should not use the container', () => {
      expect(calls).toContain('transport.prune')
      expect(container.checked).toEqual([])
      expect(container.resolved).toEqual([])
    })
  })
})
