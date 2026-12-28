import { Command } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { handlerFor } from '../handler'
import { deadLetter, retry } from '../recoverability'
import { RecordingLogger } from '../test'
import { InMemoryQueue } from '../transport'
import {
  defineWorkflow,
  InMemoryPersistence,
  PersistenceTransaction,
  WorkflowState,
  WorkflowStateVersionConflict
} from '../workflow'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

class FailingCommand extends Command {
  static readonly NAME = '@node-ts/bus-core/failing-command'
  readonly $name = FailingCommand.NAME
  readonly $version = 0

  constructor(
    readonly failure: string,
    readonly details: { text: string }
  ) {
    super()
  }
}

class SentCommand extends Command {
  static readonly NAME = '@node-ts/bus-core/sent-command'
  readonly $name = SentCommand.NAME
  readonly $version = 0

  constructor(readonly text: string) {
    super()
  }
}

class UnhandledCommand extends Command {
  static readonly NAME = '@node-ts/bus-core/unhandled-command'
  readonly $name = UnhandledCommand.NAME
  readonly $version = 0

  constructor(readonly text: string) {
    super()
  }
}

class StartWorkflow extends Command {
  static readonly NAME = '@node-ts/bus-core/start-logged-workflow'
  readonly $name = StartWorkflow.NAME
  readonly $version = 0

  constructor(readonly text: string) {
    super()
  }
}

class ContinueWorkflow extends Command {
  static readonly NAME = '@node-ts/bus-core/continue-logged-workflow'
  readonly $name = ContinueWorkflow.NAME
  readonly $version = 0

  constructor(
    readonly text: unknown,
    readonly step: 'save' | 'complete' | 'conflict' = 'save'
  ) {
    super()
  }
}

class LoggedWorkflowState extends WorkflowState {
  static readonly NAME = '@node-ts/bus-core/logged-workflow-state'
  readonly $name = LoggedWorkflowState.NAME
  text: string
  step: string
}

/**
 * Refuses the state of a workflow whose handler asks for it, as if another handler had saved it first
 */
class ConflictingPersistence extends InMemoryPersistence {
  override async saveWorkflowState<TWorkflowState extends WorkflowState>(
    workflowState: TWorkflowState
  ): Promise<void> {
    this.refuseConflict(workflowState)
    return super.saveWorkflowState(workflowState)
  }

  override async beginTransaction(): Promise<PersistenceTransaction> {
    const transaction = await super.beginTransaction()
    const save = transaction.saveWorkflowState.bind(transaction)
    transaction.saveWorkflowState = async workflowState => {
      this.refuseConflict(workflowState)
      return save(workflowState)
    }
    return transaction
  }

  private refuseConflict(workflowState: WorkflowState): void {
    const { step } = workflowState as LoggedWorkflowState
    if (step === 'conflict') {
      throw new WorkflowStateVersionConflict(
        workflowState.$name,
        workflowState.$workflowId,
        1,
        2
      )
    }
  }
}

describe('BusInstance logged values', () => {
  describe.each([
    { name: 'without withOutbox()', hasOutbox: false },
    { name: 'with withOutbox()', hasOutbox: true }
  ])('when messages fail in several ways $name', ({ hasOutbox }) => {
    const values = {
      body: `body-${randomUUID()}`,
      attribute: `attribute-${randomUUID()}`,
      'sticky attribute': `sticky-${randomUUID()}`,
      'correlation id': `correlation-${randomUUID()}`,
      'return address': `address-${randomUUID()}`
    }
    const messageId = randomUUID()
    const attributes = {
      correlationId: values['correlation id'],
      replyTo: values['return address'],
      attributes: { value: values.attribute },
      stickyAttributes: { value: values['sticky attribute'] }
    }
    const logger = new RecordingLogger()
    const queue = new InMemoryQueue({ receiveTimeoutMs: 50 })
    let bus: BusInstance

    const workflow = defineWorkflow(LoggedWorkflowState)
      .startedBy(StartWorkflow, ({ text }) => ({ text }))
      .when(
        ContinueWorkflow,
        { lookup: ({ text }) => text as string, mapsTo: 'text' },
        ({ step }, _state, ctx) =>
          step === 'complete' ? ctx.complete({ step }) : { step }
      )

    beforeAll(async () => {
      const configuration = Bus.configure()
        .withLogger(logger.factory)
        .withTransport(queue)
        .withPersistence(new ConflictingPersistence())
      if (hasOutbox) {
        configuration.withOutbox()
      }
      bus = configuration
        .withWorkflow(workflow)
        .withHandler(
          handlerFor(FailingCommand, async ({ failure }, _, ctx) => {
            const sent = new SentCommand(values.body)
            switch (failure) {
              case 'failMessage':
                return ctx.failMessage()
              case 'returnMessage':
                return ctx.returnMessage()
              case 'reply':
                return ctx.reply(sent)
              case 'late send':
                void setImmediate().then(async () => ctx.send(sent, attributes))
                return
              case 'late send after a failure':
                void setImmediate().then(async () => ctx.send(sent, attributes))
                throw new Error('Failed')
              case 'repeated ids':
                await ctx.send(sent, { ...attributes, messageId: 'repeated' })
                return ctx.send(sent, { ...attributes, messageId: 'repeated' })
              default:
                throw new Error('Failed')
            }
          })
        )
        .withHandler(handlerFor(SentCommand, async () => undefined))
        .withMiddleware({
          outgoing: async ({ message }, next) => {
            if ((message as SentCommand).text !== 'skipped') {
              await next()
            }
          }
        })
        .withRecoverability(({ message, attributes, failedAttempts }) => {
          switch ((message as FailingCommand).failure) {
            case 'policy throws':
              throw new Error('Policy failed')
            case 'policy returns an attribute':
              return attributes.stickyAttributes.value as never
            default:
              return failedAttempts < 2 ? retry(0) : deadLetter()
          }
        })
        .build()
      await bus.initialize()
      await bus.start()

      const failing = (failure: string) =>
        new FailingCommand(failure, { text: values.body })
      await bus.send(failing('throw'), { ...attributes, messageId })
      for (const failure of [
        'failMessage',
        'returnMessage',
        'reply',
        'late send',
        'late send after a failure',
        'repeated ids',
        'policy throws',
        'policy returns an attribute'
      ]) {
        await bus.send(failing(failure), attributes)
        await queue.idle()
      }
      await bus.send(new UnhandledCommand(values.body), attributes)
      await queue.sendToAddress(
        queue.endpointName,
        new UnhandledCommand(values.body),
        attributes
      )
      await bus.send(new SentCommand('skipped'), attributes)

      await bus.send(new StartWorkflow(values.body), attributes)
      await queue.idle()
      for (const message of [
        new ContinueWorkflow(values.body),
        new ContinueWorkflow(values.body, 'conflict'),
        new ContinueWorkflow(values.body, 'complete'),
        new ContinueWorkflow(values.body),
        new ContinueWorkflow({ text: values.body }),
        new ContinueWorkflow(`another-${values.body}`)
      ]) {
        await bus.send(message, attributes)
        await queue.idle()
      }
      await bus.dispose()
    })

    it.each(Object.entries(values))('should not log the %s', (_, value) => {
      expect(logger.holding(value)).toEqual([])
    })

    it('should log the name, id and failed attempts of a message that fails, with the error', () => {
      const failures = logger
        .holding('Message was unsuccessfully handled')
        .filter(log => log.includes(messageId))
      expect(failures).toHaveLength(2)
      failures.forEach((log, index) => {
        expect(log).toContain(FailingCommand.NAME)
        expect(log).toContain(`failedAttempts: ${index + 1}`)
        expect(log).toContain('Message handling failed with 1 error')
      })
    })

    it('should log a workflow state conflict once for each attempt', () => {
      const conflicts = logger.logs.filter(
        log => log.startsWith('error') && log.includes('version conflict')
      )
      expect(conflicts).toHaveLength(2)
      expect(
        logger.logs.filter(
          log =>
            log.startsWith('warn') &&
            log.includes('version conflict') &&
            !log.includes('Moving message to the dead letter queue')
        )
      ).toEqual([])
    })
  })

  describe('when a receiver passes in a message that is returned', () => {
    const body = `body-${randomUUID()}`
    const logger = new RecordingLogger()
    let error: unknown

    beforeAll(async () => {
      const bus = Bus.configure()
        .withLogger(logger.factory)
        .withTransport(new InMemoryQueue())
        .withReceiver({
          receive: async (domainMessage: FailingCommand) => ({
            id: undefined,
            domainMessage,
            raw: domainMessage,
            attributes: { attributes: {}, stickyAttributes: {} },
            failedAttempts: 0
          })
        })
        .withHandler(
          handlerFor(FailingCommand, async (_message, _attributes, ctx) =>
            ctx.returnMessage()
          )
        )
        .build()
      await bus.initialize()
      try {
        await bus.receive(new FailingCommand('return', { text: body }))
      } catch (caught) {
        error = caught
      }
      await bus.dispose()
    })

    it('should not log its body', () => {
      expect(error).toBeDefined()
      expect(logger.logs).not.toEqual([])
      expect(logger.holding(body)).toEqual([])
    })
  })
})
