---
title: Delayed delivery
titleTemplate: 'Delayed and scheduled messages in Node.js | @node-ts/bus'
description: Schedule a message to be delivered later, in minutes or months, with deliverAfter or deliverAt, on any message broker.
---

# Delayed delivery

A message can be sent or published to be delivered later, such as a payment retried in 30 seconds, a reminder sent at 9am, or an order shipped once the time to cancel it has passed. This page covers how to schedule a message, how the bus delivers it, and what it needs from your persistence.

## Sending a message later

Pass `deliverAfter`, a number of milliseconds, to `send` or `publish`:

<<< @/snippets/delayed-delivery.ts#deliver-after

Or pass `deliverAt`, a `Date`:

<<< @/snippets/delayed-delivery.ts#deliver-at

They sit next to the [message attributes](/guide/message-attributes) in the same options, and only one of them can be given: passing both doesn't compile, and throws `InvalidDeliveryOptions` from JavaScript, as does a negative `deliverAfter` or an invalid `Date`. A `deliverAt` that has already passed sends the message straight away.

## From a handler

The handler context takes the same options:

<<< @/snippets/delayed-delivery.ts#from-a-handler

Like any message sent from a handler, it's only scheduled once the message's handlers resolve, and is dropped if any of them fails. With the [transactional outbox](/guide/outbox), it's stored in the same transaction as the handlers' workflow state. It keeps the correlation id and sticky attributes of the message being handled, so a message scheduled from a [workflow](/guide/workflows) routes back to the same workflow instance when it arrives. That's how a workflow [times out](/guide/workflows/timeouts) a step.

## How messages are delivered

A scheduled message is stored in the bus' [persistence](/persistence) until it's due, and every started bus sends the messages in its persistence once they're due:

<<< @/snippets/delayed-delivery.ts#configure

Amazon SQS itself [delays a message for 15 minutes at most](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-delay-queues.html), but that limit doesn't apply here, since the bus keeps every delayed message in its persistence, however short the delay, and only sends it to the broker once it's due.

- [Outgoing middleware](/guide/middleware#outgoing-middleware) runs once, when the message is scheduled. The message is stored with the attributes, headers and `messageId` the middleware left it with, and sent to the transport as it is. Its `sentAt` is when it was scheduled.
- The bus checks its persistence every second, and when it stored a message itself, it also checks when that message is due. Postgres, MySQL and MongoDB compare due times with the database's clock, so instances whose clocks differ agree on when a message is due. A message is never delivered before its due time by that clock, and usually arrives within a second of it.
- Each bus claims due messages with a lease of 30 seconds, so several instances of a service that share a persistence send each message once. A message is deleted as soon as it's sent, and never otherwise. If the process stops before it's sent, it's sent when the lease ends, so make handlers of delayed messages idempotent, such as by checking the [message id](/guide/message-attributes/message-id).
- A delayed message is stored under its `messageId`, so give each one its own. A message whose `messageId` is already scheduled isn't stored, and the bus logs a warning.

## When sending fails

Nothing scheduled is ever dropped: a message is only deleted from the persistence once it's sent.

When one message fails to send, or takes longer than 10 seconds, the bus logs a warning and carries on. The next message it sends shows whether the broker rejected only that one, such as a message that's too large or sent to a topic that doesn't exist. If the next message is sent, the rest carry on as normal, and the rejected message is tried again each time its lease ends, waiting 30 seconds longer each time, up to 5 minutes. It's sent once the cause is fixed, or you can delete it from the persistence. The bus can also [park](#parked-messages) it, if it's the message that's at fault. A message that takes longer than 10 seconds but is sent in the end is deleted then, and isn't sent again unless its lease ended first or the bus stopped.

A message that has failed before never pauses sending, however often it fails. When a different message fails for the first time too, the broker is probably down or refusing the bus' credentials, so the bus pauses its scheduled sends and logs a warning with the error. Messages it had claimed but not tried are released for the next try. While it's paused, it tries up to three due messages, one at a time, after a second, then waits twice as long after each try that fails, up to a minute, and logs a warning at most once a minute. Stopping the bus stops these tries straight away. Once a message is sent, it logs that it resumed and sends the rest.

It also pauses, with the same waits, when the persistence can't be read. The first try that can read it resumes sending, even if nothing is due, so messages due after that leave on time.

So a broker outage pauses scheduled sends until the broker is back, and they're all sent once it is.

### Replies that can't be delivered

A [reply](/guide/workflows/request-reply) stored by the [outbox](/guide/outbox) goes to an address set by whoever sent the request, which may not exist or may not be reachable. So the bus sends stored replies separately, up to 10 at a time, and however many of them fail or hang, they never pause or hold up scheduled messages.

A reply that fails to send is kept, and tried again each time its lease ends, waiting 30 seconds longer each time, up to 5 minutes. Replies aren't paused in a broker outage, so one can arrive up to 5 minutes after the broker is back. The bus logs a warning at most once a minute, with the number of replies that failed since the last one and the error of the latest. A reply whose address the transport doesn't send to (`ReturnAddressInvalid`) is logged as an error instead, at most once a minute too: fix the configuration of the bus that sends it, such as its region or endpoint.

Replies that can never be delivered stay in the persistence until you delete them, or the bus [parks](#parked-messages) them. Many of them make other stored replies wait longer for their turn.

### Finding messages that keep failing

To find the messages that have been tried often, such as on Postgres:

```sql
SELECT id, kind, destination, attempts, message->>'$name' AS message_name, due_at
FROM "workflows"."outgoing_messages"
WHERE attempts > 5
ORDER BY due_at;
```

or on MySQL and MariaDB:

```sql
SELECT id, kind, destination, attempts, message_name, due_at
FROM `workflows`.`bus_outgoing_messages`
WHERE attempts > 5
ORDER BY due_at;
```

or on MongoDB:

```js
db.outgoingmessages.find({ attempts: { $gt: 5 } })
```

Only replies have a `destination`. A good message is tried this often too during an outage of about 8 minutes, so check that the broker is up and what's wrong with the message, such as its `destination` or a topic that's gone for good, then delete it by `id`.

## Parked messages

A message the transport refuses is tried every 5 minutes until someone deletes it. With `parkAfterRefusals`, the bus **parks** it once it's been refused that often: the message is kept with its last error, but not sent until you replay it. It's off by default.

<<< @/snippets/delayed-delivery.ts#parking

Tries end up 5 minutes apart, so 300 refusals take about a day. Don't go below 100, about 8 hours: a requester whose queue is missing needs time to be deployed again. If several buses share the persistence, set it on each one that sends stored messages, or on the [scheduler](#running-a-dedicated-scheduler).

To turn it on with Postgres, set it in the configuration, [run `bus provision`](/persistence/postgres#parked-messages) with that configuration, and only then start the service with it. Provisioning without it set doesn't add the column it needs.

`initialize()` fails if parking can't work:

- with `ParkingNotSupported` if the persistence can't park messages. `PostgresPersistence`, `MysqlPersistence`, `MongodbPersistence` and `InMemoryPersistence` can.
- with `ResourcesNotProvisioned` if the Postgres column is missing.
- with `InvalidOperation` on a [send-only bus or one with a receiver](#send-only-buses-and-lambda), which never sends what it stores.

With `dispatch: false`, it does nothing, so services can share their configuration with their scheduler. Check that the scheduler has it.

### What gets parked

Only a message the transport itself says is at fault. A failed try counts as a refusal if it ends with one of these errors:

| Error                  | Meaning                                                                        |
| ---------------------- | ------------------------------------------------------------------------------ |
| `EndpointNotFound`     | The broker answered that the queue a reply goes to doesn't exist               |
| `MessageNotSendable`   | The message is too large, or has something in it that the broker doesn't allow |
| `ReturnAddressInvalid` | The transport doesn't send to the address a reply goes to                      |

Nothing else counts: a broker that's down or throttles, a send that times out, a missing topic or denied access. **An outage never parks a message.** Messages that fail in those ways are tried until they're sent, so one whose topic is gone for good isn't parked. The query [above](#finding-messages-that-keep-failing) finds those.

A good message is parked too if its fault lasts longer than the limit, such as when:

- the queues of a requester, or a whole broker, are gone and aren't provisioned again,
- a queue in another AWS account no longer allows access, since SQS can answer that with the same error as for a missing queue, or
- the bus' own transport is set up wrongly, such as with another region, so it refuses good addresses.

It isn't lost: fix the cause, then replay it. The bus logs `Parked stored messages` as an error, at most once a minute for replies and once for the rest, with the latest one and how many there were (`parkedSinceLastLog`). Together, these logs count every message the bus knows it parked. If it can't tell, because the database didn't answer, it warns with `Failed to count that the transport refused stored messages`.

### Listing, replaying and removing them

[`bus failed`](https://www.npmjs.com/package/@node-ts/bus-cli) from `@node-ts/bus-cli` works on the bus configuration a module exports, as [`bus provision`](/guide/provisioning#exporting-the-bus-configuration) does. It only connects to the persistence, with the permissions the service itself has:

```sh
npx bus failed list dist/bus-configuration.js --source stored
npx bus failed replay dist/bus-configuration.js --source stored --id 0b0a3f6e
npx bus failed remove dist/bus-configuration.js --source stored --id 0b0a3f6e
```

- **`list`** prints each message's id, `$name`, kind, times, refusals and last error, but never its body, attributes or address, or what the broker's error said, which can quote them. `--name` and `--id` choose which, and `--limit` how many. `--check` exits with `3` if it finds any, for a scheduled job that alerts.
- **`replay`** makes messages due again: those with an `--id`, a `--name`, or `--all`. It prints them first, and replays exactly those, 100 at most. A started bus then sends them as they were stored, within about a second. It doesn't wait for that, so list them again later. One that's still refused is parked again after as many refusals as before.
- **`remove`** deletes the messages with the ids you give, 100 at most, without sending them.

`replay` and `remove` only touch messages that are parked, and take `--dry-run`. `--json` prints a report instead, described by the `StoredFailedListReport` and `StoredFailedChangeReport` types `@node-ts/bus-cli` exports. Fields may be added to it, and are only renamed or removed with a new `formatVersion`:

```json
{
  "formatVersion": 1,
  "source": "stored",
  "messages": [
    {
      "id": "0b0a3f6e",
      "messageName": "my-app/room-reserved",
      "kind": "reply",
      "dueAt": "2030-01-01T09:00:00.000Z",
      "parkedAt": "2030-01-02T10:05:00.000Z",
      "refusals": 300,
      "attempts": 301,
      "error": {
        "name": "EndpointNotFound",
        "message": "RabbitMqTransport found no queue at the return address of the message being replied to"
      }
    }
  ],
  "more": false
}
```

The same is on the bus, which doesn't need to be initialized for it:

<<< @/snippets/delayed-delivery.ts#parked-messages

There's no metric for parked messages. To have one, observe a gauge from one process:

<<< @/snippets/delayed-delivery.ts#parked-gauge

### Fixing what's wrong

A replay sends the message exactly as it was stored, so fix the cause first:

| Error                  | What to do                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EndpointNotFound`     | Look up the queue (below), and deploy or provision the service that reads it, or give the bus access to it. If that service is gone for good, remove the reply                                                                                                                                                           |
| `MessageNotSendable`   | The error names the part of the message and the limit. If the broker allows a higher one, raise it there and in the transport's configuration. If it only has a code of the broker's, the broker's own text is the `cause` in the bus' `Failed to send` logs. If the message itself is wrong, send another and remove it |
| `ReturnAddressInvalid` | Look up the address (below). If it's right, fix this bus' transport, such as its region or endpoint. If not, remove the reply                                                                                                                                                                                            |

The list leaves out the address of a reply, since whoever sent the request chose it. To see which queue is missing, look it up by `id` in the persistence, on Postgres:

```sql
SELECT id, destination
FROM "workflows"."outgoing_messages"
WHERE id = '0b0a3f6e';
```

On MySQL and MariaDB, the same from `` `workflows`.`bus_outgoing_messages` ``, or on MongoDB:

```js
db.outgoingmessages.find({ _id: '0b0a3f6e' }, { destination: 1 })
```

### Before you replay or remove a message

- **It arrives late.** A workflow's [timeout](/guide/workflows/timeouts) may no longer matter, so its handler should check the workflow's state, as always. If the workflow has completed, the timeout is ignored. A workflow whose timeout is removed never gets it.
- **It could be handled twice**, if an earlier try timed out but did arrive. The [inbox](/guide/outbox#the-inbox) skips the copy for 7 days, and a message may be parked for longer.
- **Order isn't kept.** Messages stored after it have already been sent.

### Going back to an earlier version

Versions before parking don't send parked messages either, and can share a persistence with newer ones. To make them all due again without `bus failed`, on Postgres:

```sql
UPDATE "workflows"."outgoing_messages"
SET available_at = now(), failure = NULL
WHERE available_at = 'infinity';
```

or on MongoDB:

```js
db.outgoingmessages.updateMany(
  { 'failure.parkedAt': { $exists: true } },
  { $set: { availableAt: new Date() }, $unset: { failure: '' } }
)
```

## Why transports don't delay messages

It works the same way on every transport. Transports don't delay messages themselves: SNS, which the SQS transport sends through, has no per-message delay, RabbitMQ only expires a message's TTL at the head of its queue, so a long delay can arrive late, and its delayed message plugin needs an exchange type the transport doesn't declare.

## Choosing a persistence

Scheduled messages are only as durable as the persistence they're stored in. The default `InMemoryPersistence` loses them when the process stops, so a bus that uses it logs a warning the first time it schedules a message. Use a persistence that keeps them in a database:

| Persistence                             | Stores scheduled messages in                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| [Postgres](/persistence/postgres)       | an `outgoing_messages` table in the configured schema (Postgres 9.6 or later) |
| [MySQL and MariaDB](/persistence/mysql) | a `bus_outgoing_messages` table in the configured database                    |
| [MongoDB](/persistence/mongodb)         | an `outgoingmessages` collection in the configured database                   |
| `InMemoryPersistence`                   | memory, until the process stops                                               |

A [custom persistence](/persistence/custom) stores them if it implements `storeOutgoingMessages`, `claimDueOutgoingMessages`, `deleteOutgoingMessages` and `releaseOutgoingMessages`. Scheduling a message on a persistence without them throws `DelayedDeliveryNotSupported`. [Parking](#parked-messages) needs four more.

## Sharing a persistence

Any started bus that uses a persistence sends the due messages in it through its own transport, whichever bus scheduled them. Every bus that shares a persistence, in any service, must therefore use the same broker, such as the same RabbitMQ server or the same AWS account and region for SQS. Give buses on different brokers persistences of their own, such as a schema each on Postgres. Each of these buses also needs permission to publish the others' scheduled messages, which their own [runtime permissions](/guide/provisioning#schedulers-and-shared-stores) don't include.

## Running a dedicated scheduler

By default every started bus whose persistence stores scheduled messages sends them. To leave that to one service, turn dispatching off on the others with `withDelayedDelivery({ dispatch: false })`. They still schedule messages:

<<< @/snippets/delayed-delivery.ts#dispatch-off

The scheduler is a bus configured with `asScheduler()`, the same persistence and a transport on the same broker. It can't have handlers or workflows. Started, it doesn't set up or read a queue of its own, and only sends scheduled messages and those of its own [schedules](/guide/recurring-messages):

<<< @/snippets/delayed-delivery.ts#scheduler

::: warning Parking is set on the scheduler
A message is only parked if the bus that dispatches it has `parkAfterRefusals`. If your services set it, the scheduler needs it too: with `dispatch: false`, it parks nothing. See [Parked messages](#parked-messages).
:::

It doesn't need the message types of the messages it sends, since it sends each one as it was stored. For the same reason, its [runtime permissions](/guide/provisioning#schedulers-and-shared-stores) allow publishing to any topic or exchange.

This suits AWS Lambda: a function is frozen between invocations, so it can't check for due messages. Turn dispatching off in the functions, and run the scheduler somewhere that's always on.

The outgoing messages table or collection is shared by every bus on the same database and schema, so the scheduler sends the messages of every service that uses it. Services on different brokers need schemas or databases of their own, each with its own scheduler or dispatching buses.

## Send-only buses and Lambda

Send-only buses, built with `asSendOnly()`, and buses that a [receiver](/transports/sqs-lambda) such as AWS Lambda passes messages to are never started, so they only store the messages they schedule, like a bus with dispatching turned off. A started bus that uses the same persistence, meaning the same database and schema, sends them once they're due. If no bus is running, they wait in the persistence until one starts.

With a persistence that only lives in the process, such as the default `InMemoryPersistence`, no other process could send them, so a send-only or receiver bus, or one with dispatching turned off, throws `DelayedDeliveryNotSupported` when it schedules a message, unless another bus in the same process uses the same persistence instance.

<<< @/snippets/delayed-delivery.ts#send-only

## Limits

- A scheduled message can't be cancelled. Have its handler check whether it's still needed, such as by reading the workflow state.
- It sends a message once. For one that's sent again and again, use a [schedule](/guide/recurring-messages). Don't have a handler send the next message: when a copy of a message arrives, each copy sends the next, and when one is dead-lettered, there's no next.
- A message scheduled by another process, such as a send-only bus, can arrive up to a second after it's due, since that's how often a bus checks its persistence.

## See also

- [Recurring messages](/guide/recurring-messages)
- [Middleware](/guide/middleware), which runs when a message is scheduled
- [Persistence](/persistence)
- [`SendOptions`](/api/bus-core/type-aliases/SendOptions), [`BusInstance.listParkedMessages`](/api/bus-core/classes/BusInstance#listparkedmessages), [`ParkedOutgoingMessage`](/api/bus-core/interfaces/ParkedOutgoingMessage), [`Persistence`](/api/bus-core/interfaces/Persistence) and [`scheduledMessageRoundTripTests`](/api/bus-test/functions/scheduledMessageRoundTripTests) in the API reference
