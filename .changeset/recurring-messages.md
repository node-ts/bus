---
'@node-ts/bus-core': minor
---

Send messages again and again, on a cron schedule or at an interval (#385). Declare one with `defineSchedule()` and add it with `withSchedule()`:

```ts
const nightlyReport = defineSchedule('nightly-report', {
  cron: '0 2 * * *',
  timeZone: 'Australia/Sydney',
  send: ({ scheduledFor }) =>
    GenerateReport({ asOf: scheduledFor.toISOString() })
})

Bus.configure().withPersistence(persistence).withSchedule(nightlyReport)
```

Each time is sent for once, however many instances run, and after downtime only the latest that was missed is. It needs a persistence with transactions, such as `PostgresPersistence` or `MongodbPersistence` on a replica set, but not `withOutbox()`. Run `bus provision` before you deploy the first schedule. `occurrencesOf()` lists a schedule's times. If you use `@node-ts/bus-postgres`, upgrade it too: an older version works, but one frozen process can then stop every schedule on every instance. [Recurring messages](https://node-ts.github.io/bus/guide/recurring-messages) has the rest.

Nothing changes for a bus without schedules. `beginTransaction()` of a custom persistence is given `timeoutMs` for a schedule, which it may ignore.
