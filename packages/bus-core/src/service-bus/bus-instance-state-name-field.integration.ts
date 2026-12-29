import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { Logger } from '../logger'
import { messageTypesFor, testMessageTypes } from '../test'
import { InMemoryQueue } from '../transport'
import { ClassConstructor } from '../util'
import {
  defineWorkflow,
  InMemoryPersistence,
  Workflow,
  WorkflowMapper,
  WorkflowState,
  WorkflowStateNameNotField
} from '../workflow'
import { TestCommand } from '../workflow/test'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

const STATE_NAME = '@node-ts/bus-core/state-name-field'

class GetterState extends WorkflowState {
  get $name() {
    return STATE_NAME
  }
}

abstract class NamedByStaticState extends WorkflowState {
  static NAME: string
  get $name() {
    return (this.constructor as typeof NamedByStaticState).NAME
  }
}

class InheritedAccessorState extends NamedByStaticState {
  static override NAME = STATE_NAME
}

class GetterAndSetterState extends WorkflowState {
  get $name() {
    return STATE_NAME
  }
  set $name(_name: string) {
    // Ignored
  }
}

class PrototypePropertyState extends WorkflowState {
  declare readonly $name: string
}
Object.assign(PrototypePropertyState.prototype, { $name: STATE_NAME })

const stateWithField = (field: PropertyDescriptor) =>
  class DefinedPropertyState extends WorkflowState {
    declare readonly $name: string
    constructor() {
      super()
      Object.defineProperty(this, '$name', { value: STATE_NAME, ...field })
    }
  }

class ConstructorAssignedState extends WorkflowState {
  readonly $name: string
  constructor() {
    super()
    this.$name = STATE_NAME
  }
}

const classWorkflow = (workflowStateType: ClassConstructor<WorkflowState>) =>
  class TestNamedStateWorkflow extends Workflow<WorkflowState> {
    configureWorkflow(
      mapper: WorkflowMapper<WorkflowState, TestNamedStateWorkflow>
    ): void {
      mapper.withState(workflowStateType).startedBy(TestCommand, 'start')
    }

    start() {
      return {}
    }
  }

const functionWorkflow = (workflowStateType: ClassConstructor<WorkflowState>) =>
  defineWorkflow(workflowStateType).startedBy(TestCommand, () => ({}))

const configure = () =>
  Bus.configure()
    .withLogger(() => Mock.ofType<Logger>().object)
    .withMessageTypes(testMessageTypes, messageTypesFor(STATE_NAME))

describe('BusInstance', () => {
  describe.each([
    ['a getter', GetterState],
    ['an accessor of its base class', InheritedAccessorState],
    ['a getter and a setter', GetterAndSetterState],
    ['a property of its prototype', PrototypePropertyState],
    ['a field that is not enumerable', stateWithField({ writable: true })],
    ['a field that is not writable', stateWithField({ enumerable: true })]
  ])('when a workflow state declares its $name as %s', (_, stateType) => {
    let sut: BusInstance
    let error: WorkflowStateNameNotField

    beforeAll(async () => {
      sut = configure().withWorkflow(classWorkflow(stateType)).build()
      error = (await sut
        .initialize()
        .catch((e: unknown) => e)) as WorkflowStateNameNotField
    })

    afterAll(async () => sut.dispose())

    it('should fail to initialize a class workflow, naming the state and the fix', () => {
      expect(error).toBeInstanceOf(WorkflowStateNameNotField)
      expect(error.message).toContain(stateType.name)
      expect(error.message).toContain(STATE_NAME)
      expect(error.help).toContain('readonly $name =')
    })

    it('should refuse it in defineWorkflow', () => {
      expect(() => functionWorkflow(stateType)).toThrow(
        WorkflowStateNameNotField
      )
    })
  })

  describe.each([
    ['no', undefined],
    ['an empty', '']
  ])('when a workflow state has %s $name', (_, value) => {
    it('should say that it has no $name', () => {
      const field = { value, enumerable: true, writable: true }
      expect(() => functionWorkflow(stateWithField(field))).toThrow(
        'Workflow state DefinedPropertyState has no $name'
      )
    })
  })

  describe.each([
    ['class', classWorkflow(ConstructorAssignedState)],
    ['function', functionWorkflow(ConstructorAssignedState)]
  ])(
    'when the state of a %s workflow sets its $name in its constructor',
    (_, workflow) => {
      const persistence = new InMemoryPersistence()
      let sut: BusInstance

      beforeAll(async () => {
        const handled = new EventEmitter()
        sut = configure()
          .withTransport(new InMemoryQueue({ receiveTimeoutMs: 50 }))
          .withPersistence(persistence)
          .withWorkflow(workflow)
          .withMiddleware({
            incoming: async (_context, next) => {
              await next()
              handled.emit('handled')
            }
          })
          .build()
        await sut.initialize()
        await sut.start()
        const isHandled = once(handled, 'handled')
        await sut.send(new TestCommand('value'))
        await isHandled
      })

      afterAll(async () => sut.dispose())

      it('should save the state it starts', () => {
        expect(persistence.length(ConstructorAssignedState)).toEqual(1)
      })
    }
  )
})
