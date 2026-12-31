---
title: Recurring messages
titleTemplate: ':title on a cron schedule | @node-ts/bus'
description: Send a message on a cron schedule or at an interval with defineSchedule() and withSchedule(), once for each time however many instances run.
---

# Recurring messages

Some work has to be done again and again, such as a report each night or a cleanup every 15 minutes. A schedule sends a command, or publishes an event, at those times, and an ordinary handler does the work. Your database keeps track of what was sent, so each time is sent for once however many instances of the service run. There's no other process to deploy.

To send a message once, later, use [delayed delivery](/guide/delayed-delivery).

## Declaring a schedule

Give the schedule an id, the times and a function that creates the message:

<<< @/snippets/recurring-messages.ts#cron

Or an interval, in milliseconds, from a minute to 366 days:

<<< @/snippets/recurring-messages.ts#every

Then add it to the bus, with a [persistence](/persistence) that supports transactions:

<<< @/snippets/recurring-messages.ts#configure

Run [`bus provision`](/guide/provisioning) before you deploy the first version with a schedule, since it needs a table or collection called `bus_schedules` (`bus_workflow_bus_schedules` on MySQL), and the topic of its message.

`scheduledFor` is the time that the message is for. It can be sent later than that, so have the handler work with it rather than with the current time.

### The function

- It isn't async. Read what the work needs in the handler, which is retried if that fails.
- **It mustn't have side effects.** The bus also calls it when it's provisioned and initialized, to learn which message it creates.
- It always returns the same type of message. Define a schedule for each type. The compiler checks that too, but can't for a type parameter: in a generic function of your own that calls `defineSchedule()`, type this one as `() => Command`.

If the function throws, or the transport would refuse its message, the bus doesn't initialize, and `ScheduledMessageInvalid` names the schedule.

## When it's due

### Cron expressions

An expression has five fields. The compiler checks one that's written out, and `defineSchedule()` checks any other.

| Field            | Values                                                |
| ---------------- | ----------------------------------------------------- |
| Minute           | `0` to `59`                                           |
| Hour             | `0` to `23`                                           |
| Day of the month | `1` to `31`                                           |
| Month            | `1` to `12`, or `JAN` to `DEC`                        |
| Day of the week  | `0` to `7`, or `SUN` to `SAT`; `0` and `7` are Sunday |

Each takes `*`, a value, a range such as `MON-FRI`, a step such as `*/15` or `9-17/2`, or a list of those such as `0,30`.

- If both days are set, either will do: `0 9 1 * MON` is at 09:00 on the first of the month and on each Monday. If one of them starts with `*`, both have to match: `0 9 */2 * MON` is at 09:00 on Mondays whose date is odd.
- A range can't go past the end of the week, so write `6-7` rather than `SAT-SUN`.
- There are no seconds, and no `@daily`, `L`, `W` or `#`.

`timeZone` is required, so that a schedule doesn't move with the server it runs on. When that zone's clocks change:

- a time that's skipped comes as much later as the clocks moved: 02:30 is sent at 03:30.
- of a time that comes twice, the first counts.
- an expression that matches every hour, such as `*/10 * * * *`, follows real time, without a pause or a double.

The rules of time zones come with Node.js. When a country changes them, update Node.js on every instance: until then, old and new instances can each send at their own time.

### Intervals

The times of `every` count from 1970 in UTC, not from when the process started, so every instance has the same ones. `15 * 60_000` is at 0, 15, 30 and 45 minutes past the hour, and `24 * 60 * 60_000` at midnight UTC.

## What's guaranteed

- **Each time is sent for once.** One instance records it in the database and stores the message, in one transaction, then sends it as the [outbox](/guide/outbox) does. If its process is killed after that, the message is sent from the database within about 30 seconds.
- **It's delivered at least once**, like any message. One that the broker got just before a process was killed can arrive again, with the same [message id](/guide/message-attributes/message-id). With `withOutbox()`, the [inbox](/guide/outbox#the-inbox) skips the copy.
- **After downtime, only the latest time that was missed is sent.** A service that was down for a weekend sends one nightly report, not three. A new schedule sends nothing for the time before.
- **A failure doesn't lose the time.** If the database can't be reached or the function throws, the bus logs an error and tries again, for longer and longer, up to a minute, until the next time is due.

What isn't:

- **Many at once take a moment.** Each instance sends two at a time, so that hundreds that are due at the same minute don't take all its connections. If a slow database makes that take until a schedule's next time, only the next one is sent.
- **Work can overlap.** The next message is sent on time even if the last is still being handled. If that does harm, make the interval longer, or have the handler take a lock, such as `pg_try_advisory_xact_lock` on Postgres.
- **The clocks have to be about right.** Each instance goes by its own, so synchronise them, such as with NTP. A clock that's ahead sends early. The bus ignores a time that's more than a minute ahead of its own clock, whoever wrote it, and logs an error if it read that time from the database.
- **A failover to a database that missed the last commits can send a time again**, with the same message id. Synchronous replication prevents that.

A handler that takes minutes needs a transport that [renews its lease](/guide/long-running-processes), for 5 minutes unless you raise that, and should stop when `ctx.signal` is aborted.

### When a process hangs

A process that hangs, or whose host is gone, while it sends holds that schedule until the database ends its transaction. On Postgres and MySQL that takes 10 seconds. On MongoDB it takes 60 to 90 seconds, unless you lower the server's `transactionLifetimeLimitSeconds`. The times in between are skipped, other than the latest.

If the process runs, but its outgoing middleware or the database doesn't answer, the bus gives up on that try after 15 seconds, rolls its transaction back and tries again. Nothing is sent for the try it gave up on.

A connection that went silent can't be rolled back, and stays in use until it's closed, such as by [TCP keepalive](/persistence/postgres#when-the-database-stops-answering). If the database's host is gone, that can take about 15 minutes. Schedules hold two at most, so that handlers keep the others. While both are silent, that instance sends no schedule's message, and logs a warning. Other instances do, if their connections answer.

## Where to declare it

**Declare each schedule on one bus.** The table keeps them apart by the name of the bus' queue and the schedule's id, so the same schedule on two buses, such as a service and its scheduler, is sent by both. If they share their configuration, leave `withSchedule()` out of what's shared.

Every started instance of that bus sends, whether or not it uses `withOutbox()`. A bus that isn't started can't: `build()` throws `InvalidOperation` with `asSendOnly()` or `withReceiver()`. For a service on AWS Lambda, declare it on a [scheduler](/guide/delayed-delivery#running-a-dedicated-scheduler) that's always on:

<<< @/snippets/recurring-messages.ts#scheduler

### What it needs

- A persistence with transactions. `build()` throws `SchedulesNotSupported` for one without. [Postgres](/persistence/postgres) has to be 9.6 or later. [MySQL and MariaDB](/persistence/mysql) work as they are, and [MongoDB](/persistence/mongodb#transactions) a replica set or sharded cluster. `InMemoryPersistence` works for development: each process then sends every time, and forgets what it sent when it stops.
- On Postgres, the version of `@node-ts/bus-postgres` that supports this, so upgrade it together with `@node-ts/bus-core`. An older one works, but ignores the 10 seconds above, so one frozen process can stop every schedule on every instance.
- A bus that sends what's stored. With `withDelayedDelivery({ dispatch: false })` on this bus and no other that dispatches, a message that the broker refuses at first stays in the database.
- The table or collection, and the topic or exchange of the message. `bus provision` creates them. `initialize()` checks both, unless it's configured with `withResourceVerification(false)`, so on SQS the service needs `sns:GetTopicAttributes` on the topic. `bus provision --permissions` prints everything it needs.

## Changing a schedule

| Change                         | What happens                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| Its times                      | It's sent at the new ones from the deploy on. Those missed before that aren't              |
| Its message or function        | The next message is the new one. Deploy the handler first, or in the same version          |
| Its id, or the bus' queue name | It's another schedule, that starts now. The time in between can be sent twice or skipped   |
| Removing it                    | It stops once no old instance runs. Its row stays                                          |
| Adding it again                | With the same times, the latest one it missed meanwhile is sent at once, as after downtime |

During a rolling deploy, instances of both versions send, each at the times it knows. A time that both have is sent for once.

One case can lose a time: an old instance sends while the new version, with other times, already runs, and the service is then down at the first of the new times. That one isn't sent afterwards.

## Looking at them

The bus logs the next time of each schedule when it starts, and each message it sends. To see what was sent last, on Postgres:

```sql
SELECT data->>'endpoint' AS endpoint, data->>'scheduleId' AS schedule, data->>'last' AS last
FROM "workflows"."bus_schedules";
```

on MySQL and MariaDB:

```sql
SELECT json_value(data, '$.endpoint') AS endpoint, json_value(data, '$.scheduleId') AS schedule, json_value(data, '$.last') AS last
FROM `workflows`.`bus_workflow_bus_schedules`;
```

or on MongoDB:

```js
db.bus_schedules.find()
```

To run one now, send its message yourself. To pause one, have its handler check a setting, and do nothing while it's off. Don't remove the schedule for that: once it's added again, the latest time that passed meanwhile is sent at once. For a monthly one, that can be weeks late.

`bus.health()` doesn't tell whether a schedule's message could be sent. The bus logs an error if it couldn't.

## Testing

`occurrencesOf()` lists the times as the bus works them out, and `createMessage()` creates the message for one:

<<< @/snippets/recurring-messages.ts#testing

## Limits

- Schedules are part of the code. For ones that users create, keep them in a table of your own, and have the handler of a schedule that runs each minute send what's due.
- An interval is from a minute to 366 days, and an id has 200 characters at most.
- `bus provision --strict` can't tell what a schedule's function returns, but doesn't need to: the bus calls it.

## See also

- [Delayed delivery](/guide/delayed-delivery), for a message that's sent once
- [Testing](/guide/testing), for the handlers
- [`defineSchedule`](/api/bus-core/functions/defineSchedule), [`occurrencesOf`](/api/bus-core/functions/occurrencesOf) and [`BusConfiguration.withSchedule`](/api/bus-core/classes/BusConfiguration#withschedule) in the API reference
