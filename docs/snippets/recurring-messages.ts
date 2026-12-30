import {
  Bus,
  defineSchedule,
  handlerFor,
  occurrencesOf
} from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import assert from 'node:assert/strict'

// #region cron
export const GenerateReport = defineCommand('my-app/generate-report')<{
  asOf: string
}>()

export const nightlyReport = defineSchedule('nightly-report', {
  cron: '0 2 * * *',
  timeZone: 'Australia/Sydney',
  send: ({ scheduledFor }) =>
    GenerateReport({ asOf: scheduledFor.toISOString() })
})
// #endregion cron

// #region every
export const CleanupDue = defineEvent('my-app/cleanup-due')()

export const cleanup = defineSchedule('cleanup', {
  every: 15 * 60_000,
  publish: () => CleanupDue()
})
// #endregion every

const persistence = new PostgresPersistence({
  connection: {
    connectionString: 'postgres://postgres:password@localhost:5432/postgres'
  },
  schemaName: 'workflows'
})
const connectionString = 'amqp://guest:guest@localhost'

// #region configure
const bus = Bus.configure()
  .withTransport(
    new RabbitMqTransport({ queueName: 'reports', connectionString })
  )
  .withPersistence(persistence)
  .withHandler(
    handlerFor(GenerateReport, async ({ asOf }) => {
      // Use the time it was scheduled for, since it can arrive later
      console.log('Generating the report of', asOf)
    })
  )
  .withSchedule(nightlyReport, cleanup)
  .build()

await bus.initialize()
await bus.start()
// #endregion configure

// #region scheduler
export const scheduler = Bus.configure()
  .withTransport(
    new RabbitMqTransport({ queueName: 'reports-scheduler', connectionString })
  )
  .withPersistence(persistence)
  .asScheduler()
  .withSchedule(nightlyReport)
  .build()
// #endregion scheduler

// #region testing
// 2am in Sydney, before and after its clocks go forward on 4 October
assert.deepEqual(
  occurrencesOf(nightlyReport, {
    after: new Date('2026-10-02T00:00:00.000Z'),
    count: 3
  }),
  [
    new Date('2026-10-02T16:00:00.000Z'),
    new Date('2026-10-03T16:00:00.000Z'),
    new Date('2026-10-04T15:00:00.000Z')
  ]
)

const message = nightlyReport.createMessage({
  scheduledFor: new Date('2026-10-02T16:00:00.000Z')
})
assert.equal(message.asOf, '2026-10-02T16:00:00.000Z')
// #endregion testing
