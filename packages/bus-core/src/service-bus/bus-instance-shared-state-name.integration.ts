import { Message, MessageDeclaration } from '@node-ts/bus-messages'
import { Mock } from 'typemoq'
import { Logger } from '../logger'
import { messageTypesFor, testMessageTypes } from '../test'
import { ClassConstructor } from '../util'
import {
  defineWorkflow,
  FunctionWorkflow,
  InMemoryPersistence,
  Workflow,
  WorkflowMapper,
  WorkflowNameAlreadyRegistered,
  WorkflowState
} from '../workflow'
import { FinalTask, TaskRan, TestCommand } from '../workflow/test'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

const SHARED_NAME = '@node-ts/bus-core/shared-state'

const stateNamed = (stateName: string): ClassConstructor<WorkflowState> =>
  // Returned straight from the function, so the class has no name, as a minifier can leave it
  class extends WorkflowState {
    readonly $name = stateName
  }

/**
 * Creates a class workflow, whose class has no name unless `className` is given
 */
const classWorkflow = (
  workflowStateType: ClassConstructor<WorkflowState>,
  message: MessageDeclaration<Message>,
  className = ''
) => {
  class TestStatefulWorkflow extends Workflow<WorkflowState> {
    configureWorkflow(
      mapper: WorkflowMapper<WorkflowState, TestStatefulWorkflow>
    ): void {
      mapper.withState(workflowStateType).startedBy(message, 'start')
    }

    start() {
      return {}
    }
  }
  return Object.defineProperty(TestStatefulWorkflow, 'name', {
    value: className
  })
}

const configure = () =>
  Bus.configure()
    .withLogger(() => Mock.ofType<Logger>().object)
    .withMessageTypes(
      testMessageTypes,
      messageTypesFor('first-state', 'second-state')
    )
    .withPersistence(new InMemoryPersistence())

const catchError = async (
  fn: () => Promise<unknown>
): Promise<WorkflowNameAlreadyRegistered> =>
  fn().then(
    () => undefined,
    (error: unknown) => error
  ) as Promise<WorkflowNameAlreadyRegistered>

describe('BusInstance', () => {
  const SharedState = stateNamed(SHARED_NAME)

  describe.each<
    [
      string,
      (
        | ClassConstructor<Workflow<WorkflowState>>
        | FunctionWorkflow<WorkflowState>
      )[],
      string[]
    ]
  >([
    [
      'two class workflows have different state classes with the same $name',
      [
        classWorkflow(stateNamed(SHARED_NAME), TestCommand, 'OrderWorkflow'),
        classWorkflow(stateNamed(SHARED_NAME), TaskRan, 'RefundWorkflow')
      ],
      [
        `OrderWorkflow (started by ${TestCommand.NAME})`,
        `RefundWorkflow (started by ${TaskRan.NAME})`
      ]
    ],
    [
      'two class workflows have the same state class',
      [
        classWorkflow(SharedState, TestCommand, 'OrderWorkflow'),
        classWorkflow(SharedState, TaskRan, 'RefundWorkflow')
      ],
      [
        `OrderWorkflow (started by ${TestCommand.NAME})`,
        `RefundWorkflow (started by ${TaskRan.NAME})`
      ]
    ],
    [
      'a class workflow and a defineWorkflow workflow have states with the same $name',
      [
        classWorkflow(stateNamed(SHARED_NAME), TestCommand, 'OrderWorkflow'),
        defineWorkflow(stateNamed(SHARED_NAME)).when(TaskRan, () => ({}))
      ],
      [
        `OrderWorkflow (started by ${TestCommand.NAME})`,
        `defineWorkflow(a class with no name) (handles ${TaskRan.NAME})`
      ]
    ],
    [
      'two class workflows that share a state $name have the same class name',
      [
        classWorkflow(stateNamed(SHARED_NAME), TestCommand, 'i'),
        classWorkflow(stateNamed(SHARED_NAME), TaskRan, 'i')
      ],
      [`i (started by ${TestCommand.NAME})`, `i (started by ${TaskRan.NAME})`]
    ],
    [
      'two class workflows that share a state $name have no class names and handle the same message',
      [
        classWorkflow(stateNamed(SHARED_NAME), TestCommand),
        classWorkflow(stateNamed(SHARED_NAME), TestCommand)
      ],
      [
        `a class with no name (started by ${TestCommand.NAME})`,
        `a class with no name (started by ${TestCommand.NAME})`
      ]
    ]
  ])('when %s', (_, workflows, workflowNames) => {
    let sut: BusInstance
    let provisionError: WorkflowNameAlreadyRegistered
    let initializeError: WorkflowNameAlreadyRegistered

    beforeAll(async () => {
      const provisioned = configure()
        .withWorkflow(...workflows)
        .build()
      provisionError = await catchError(async () => provisioned.provision())
      await provisioned.dispose()

      sut = configure()
        .withWorkflow(...workflows)
        .build()
      initializeError = await catchError(async () => sut.initialize())
    })

    afterAll(async () => sut.dispose())

    it('should fail provisioning and initializing', () => {
      expect(provisionError).toBeInstanceOf(WorkflowNameAlreadyRegistered)
      expect(initializeError).toBeInstanceOf(WorkflowNameAlreadyRegistered)
    })

    it('should name both workflows, the $name they share and the fix', () => {
      expect(initializeError.workflows).toEqual(workflowNames)
      workflowNames.forEach(name =>
        expect(initializeError.message).toContain(name)
      )
      expect(initializeError.message).toContain(SHARED_NAME)
      expect(initializeError.help).toContain(
        'each workflow a state class with its own $name'
      )
    })
  })

  describe('when two defineWorkflow workflows started by the same message have states with the same $name', () => {
    it('should refuse the second one as it is registered, telling them apart', () => {
      class OrderState extends WorkflowState {
        readonly $name = SHARED_NAME
      }
      expect(() =>
        configure().withWorkflow(
          defineWorkflow(OrderState)
            .startedBy(TestCommand, () => ({}))
            .when(TaskRan, () => ({})),
          defineWorkflow(SharedState)
            .startedBy(TestCommand, () => ({}))
            .when(FinalTask, () => ({}))
        )
      ).toThrow(
        `the same $name (${SHARED_NAME}):` +
          ` defineWorkflow(OrderState) (started by ${TestCommand.NAME}, handles ${TaskRan.NAME}) and` +
          ` defineWorkflow(a class with no name) (started by ${TestCommand.NAME}, handles ${FinalTask.NAME})`
      )
    })
  })

  describe('when workflows and states with no class names have different $names', () => {
    let sut: BusInstance

    beforeAll(async () => {
      sut = configure()
        .withWorkflow(
          classWorkflow(stateNamed('first-state'), TestCommand),
          classWorkflow(stateNamed('second-state'), TestCommand)
        )
        .build()
    })

    afterAll(async () => sut.dispose())

    it('should initialize', async () => {
      await expect(sut.initialize()).resolves.toBeUndefined()
    })
  })
})
