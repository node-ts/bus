---
title: Handling dead letters
titleTemplate: 'Dead letter queues: replay or remove messages | @node-ts/bus'
description: What to do when a message is in the dead letter queue. List dead letters with bus failed, find out why each failed, then replay or remove it.
---

# Handling dead letters

A message in a dead letter queue failed every attempt, and waits there for someone to replay or remove it. Other messages are still handled. This page is for when you've found one.

On RabbitMQ, Amazon SQS, Google Cloud Pub/Sub, Redis, NATS and Postgres, [`bus failed`](https://www.npmjs.com/package/@node-ts/bus-cli) from `@node-ts/bus-cli` does it, with the bus configuration that a module exports, as [`bus provision`](/guide/provisioning#exporting-the-bus-configuration) does:

```sh
npx bus failed list dist/bus-configuration.js --source dead-letters
```

```txt
Found 1 dead letter of reservations-service:

  d309b4cb343163c3  reservations/reserve-room
    Failed 2026-12-30T03:17:11.474Z after 10 attempts, messageId d1d72c28-ebe8-4fb3-a0a4-5b19e248fe30
    Error: The booking API answered 503 for booking-1

Left alone: 3 of billing-service
```

1. **List them.** The module says whose: only that service's are listed, with [why they failed](#why-it-failed). Those of [other services](#shared-queues) in the same queue are counted.
2. **Fix the cause**, and deploy the fix. If a dependency was down, check that it's back. A message that's replayed before that fails again, and comes back.
3. **[Decide](#replay-or-delete)** whether to replay or remove it, then [do it](#bus-failed).

For Azure Service Bus, there's [a script](#azure-service-bus) instead.

How long you have depends on the broker:

- **Amazon SQS** deletes a dead letter after 14 days by default. For one without a `bus-failure`, which SQS moved itself, the 14 days count from when the message was first sent, not from when it failed.
- **Redis** deletes them after 14 days by default.
- **Google Cloud Pub/Sub** deletes them after 31 days, the longest it allows.
- **RabbitMQ, Azure Service Bus, NATS and Postgres** keep them until you remove them, unless you gave the queue a time limit.

If there are many, look at one first. Messages that failed for the same reason can be replayed together.

## Listing, replaying and removing them {#bus-failed}

```sh
# Replay one, after a look at what that would do
npx bus failed replay dist/bus-configuration.js --source dead-letters --id d309b4cb343163c3 --dry-run
npx bus failed replay dist/bus-configuration.js --source dead-letters --id d309b4cb343163c3

# Replay those that failed in an outage
npx bus failed replay dist/bus-configuration.js --source dead-letters \
  --failed-after 2026-12-30T03:00:00Z --failed-before 2026-12-30T04:00:00Z

# Delete one for good
npx bus failed remove dist/bus-configuration.js --source dead-letters --id d309b4cb343163c3
```

- **`list`** prints the first 100, or as many as `--limit` says. `--id`, `--name`, `--failed-after` and `--failed-before` choose which.
- **`replay`** puts messages back in the service's own queue, where a started service handles them. Choose them with `--id`, with those filters, or with `--all`. It prints them first, then replays exactly those: 100, or up to 1,000 with `--limit`. For more, check that these are handled, then run it again.
- **`remove`** deletes the messages with the ids you give, 1,000 at most.

An `--id` can also be the message's `messageId`, unless two dead letters have the same one.

**The service can keep running.** A message that fails again isn't replayed twice. The command only looks at what was there when it began, and a few that came just after.

**If it says that there may be more**, it couldn't see everything, such as because someone else was looking on RabbitMQ or SQS. An id that it didn't find may then still be there, so don't take that for replayed. Run it again a little later.

**If it's interrupted**, no message is lost, but one can be both replayed and still a dead letter. Each id is printed just before it's changed, so **only the last id printed can be in doubt**, and those before it are done. Unless the command was killed, it also names that one as `In doubt`. See whether it was handled before you replay it again. `Ctrl+C` finishes the message in hand and puts the others back, as does closing a pipe such as `| head`. Pressing it again ends the command at once. If RabbitMQ itself crashed, [more can be in doubt](#rabbitmq).

**The body, attributes and headers of a message are never printed**, nor is the stack of its error. The error's message is, since you need it, but your code or a library wrote it, so it can quote the message. To see a message itself, use the broker's own tools.

### In scripts and monitoring {#json}

`--json` prints a report instead, described by the `DeadLetterListReport` and `DeadLetterChangeReport` types that `@node-ts/bus-cli` exports. It leaves out the message of each error, as it tends to end up in logs, unless you pass `--errors`. Fields may be added to it, and are only renamed or removed with a new `formatVersion`:

```json
{
  "formatVersion": 1,
  "source": "dead-letters",
  "endpoint": "reservations-service",
  "messages": [
    {
      "id": "d309b4cb343163c3",
      "messageId": "d1d72c28-ebe8-4fb3-a0a4-5b19e248fe30",
      "messageName": "reservations/reserve-room",
      "failedAt": "2026-12-30T03:17:11.474Z",
      "failedAttempts": 10,
      "error": { "name": "Error" }
    }
  ],
  "more": false,
  "incomplete": false,
  "others": [{ "endpoint": "billing-service", "count": 3 }]
}
```

`incomplete` means that there may be more, such as those someone else was looking at. What's in `notFound` may then still be there. In `others`, those without an `endpoint` don't say whose they are.

| Exit code | Meaning                                                                                               |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `0`       | It did what you asked, and saw all dead letters, or all that you gave an `--id` for. Some may be gone |
| `1`       | It failed or was stopped part way, or the report is `incomplete`                                      |
| `2`       | The options can't be used                                                                             |
| `3`       | With `list --check`, this service has dead letters                                                    |

Run `list --check` now and then, such as after a deployment. For an alert, use [your broker's metric](/guide/scaling-and-monitoring#what-to-alert-on): on RabbitMQ and SQS, each check takes the messages from the queue and puts them back.

The same is on the bus:

<<< @/snippets/dead-letters.ts#api

### Permissions {#permissions}

It connects as the service does, but a service doesn't need to read its dead letters, so [`bus provision --permissions`](/guide/provisioning) leaves these out. Give them to whoever runs the command:

| Broker               | What it needs, besides what the service has                                                                                                                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RabbitMQ             | Nothing over AMQP. If you set [`managementUrl`](#rabbitmq), a user that can use the management API                                                                                                                                                                           |
| Amazon SQS           | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` and `sqs:GetQueueAttributes` on the dead letter queue, and `sqs:SendMessage` on the service queue. With [KMS keys](/transports/amazon-sqs#encryption), also `kms:Decrypt` and `kms:GenerateDataKey` |
| Google Cloud Pub/Sub | The roles `roles/pubsub.subscriber` on the dead letter queue's subscription, `roles/pubsub.viewer` on that and the service queue's, and `roles/pubsub.publisher` on the service queue's topic                                                                                |
| Redis                | The commands `XRANGE` and `XREVRANGE`, for the ACL user                                                                                                                                                                                                                      |
| NATS                 | To publish to `$JS.API.STREAM.INFO.bus-dead-letters`, `$JS.API.STREAM.MSG.GET.bus-dead-letters` and `$JS.API.STREAM.MSG.DELETE.bus-dead-letters`                                                                                                                             |
| Postgres             | `SELECT` and `DELETE` on `transport_dead_letters`                                                                                                                                                                                                                            |

## Whose message is it? {#shared-queues}

On RabbitMQ, Amazon SQS, Azure Service Bus and Google Cloud Pub/Sub, **services share one dead letter queue** unless each has [its own](/guide/deploying#naming-queues): `dlq` on SQS, and `dead-letter` on the others. An event that two services handle can be in there twice, once for each. Postgres, Redis and NATS keep each service's apart.

Each message has to go back to the service that failed on it. That's the `endpoint` in its `bus-failure`, which is the name of that service's queue. `bus failed` compares that with the queue of the bus it's given, and never changes a message of another service. For a message without a `bus-failure`, it asks the broker where it came from.

Some don't say whose they are, such as one that was put there by hand. Those are only counted: replay them with the broker's own tools.

::: warning Tools that move or empty a whole queue
A RabbitMQ shovel, an SQS redrive, and purging a queue don't look at whose a message is. On a shared queue, they send every service's messages to one service, or delete them all. The others never get theirs back, and that one handles the same event more than once. Only use them on a dead letter queue that a single service uses.
:::

## Why a dead letter failed {#why-it-failed}

The bus adds a `bus-failure` header to each message that it dead-letters:

```json
{
  "error": {
    "name": "Error",
    "message": "The booking API answered 503 for booking-1",
    "stack": "Error: The booking API answered 503 for booking-1\n    at …"
  },
  "failedAttempts": 10,
  "endpoint": "reservations-service",
  "messageId": "d1d72c28-ebe8-4fb3-a0a4-5b19e248fe30",
  "failedAt": "2026-12-30T03:17:11.474Z"
}
```

`error` is what your handler threw the last time, with the line of code in `stack`. The attempts before it may have failed for other reasons: look for `Message was unsuccessfully handled` in the logs of the service in `endpoint`, with the same `messageId`.

These errors come from the bus rather than from your code:

| `error.name`                                   | What happened                                                                                                                                                     | What to do                                                                                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HandlerNotRegistered`                         | The service has no handler for the message                                                                                                                        | If a new version has one, finish its deployment and replay. If the handler was removed, delete the message and the [subscription that's left](/guide/recoverability#leftover-subscriptions) |
| `HandlerDispatchRejected`                      | Several handlers of the message failed                                                                                                                            | The error's `message` has what each of them threw                                                                                                                                           |
| `WorkflowHandlerFailed`                        | A step of a [workflow](/guide/workflows) failed                                                                                                                   | The error's `message` names the workflow and ends with what its handler threw                                                                                                               |
| `MessageAbandoned`                             | The message was delivered again and again without being settled, so it may [crash the process](/guide/recoverability#messages-that-never-finish) or take too long | Find out why the process stopped just before `failedAt`, or which call in the handler hangs. The message may have been handled, so check that before you replay it                          |
| `ReceivedMessageSchemaMismatch`                | The message doesn't match its schema                                                                                                                              | [Run the schema on it](/guide/messages/schemas#when-a-message-doesn-t-match) to see why. Fix the schema and replay, or fix the sender and delete the message                                |
| `FailMessageRequested`                         | A handler or middleware called `failMessage()`                                                                                                                    | Find out why in that code. It fails again unless the reason is gone                                                                                                                         |
| `ReceivedMessageInvalid`, `SnsEnvelopeMissing` | The message can't be read, so something other than a bus probably sent it                                                                                         | Fix the sender, and delete it                                                                                                                                                               |
| `EndpointNotFound`, `ReturnAddressInvalid`     | The handler replied to a queue that doesn't exist or can't be used                                                                                                | Fix the [return address](/guide/workflows/request-reply#the-return-address) of the service that sent the request                                                                            |
| `MessageNotSendable`                           | The handler sent a message that the broker would refuse                                                                                                           | The error names the message and the attribute. [Change it where it's set](/guide/message-attributes#attributes-the-broker-refuses)                                                          |

**Without a `bus-failure`**, the broker moved the message itself, after it was delivered too many times without being settled. That happens on Amazon SQS and Azure Service Bus, and rarely on Google Cloud Pub/Sub, and means the same as `MessageAbandoned`: a crash, or a handler that takes longer than the [time it has](/guide/long-running-processes#how-long-a-handler-can-take), 5 minutes by default. One that hangs each time gets there after about 80 minutes on Amazon SQS.

[Failure metadata](/guide/recoverability#failure-metadata) describes each field, and how to read it from code.

## Replay or remove a dead letter {#replay-or-delete}

**Replay** a message when its work still has to be done. It goes to the back of the service's queue, behind newer messages, with the attributes and `messageId` it had. It gets all its attempts again, except perhaps after an [SQS redrive](#amazon-sqs-redrive). Before you do:

- **Check that it's still wanted.** Hours later, an old command can do harm, such as charging for an order that was cancelled since.
- **Check what its handlers did before they failed.** What they wrote to your own database, or did in another system, isn't undone, unless it was written in the [outbox](/guide/outbox)'s transaction. If they aren't [idempotent](/guide/message-attributes/message-id), it happens again.
- **Check that order doesn't matter.** What was sent after it has probably been handled already, so an old update can overwrite a newer one.
- **Replay one first**, and see that it's handled. Then replay the rest.

With `withOutbox()`, a message that the service has already handled is [skipped](/guide/outbox#the-inbox), so replaying one twice is safe for 7 days.

**Remove** a message when its work is done, or shouldn't be done any more. That can't be undone, so save what it says first if someone may ask for it.

Below is what differs on each broker. In the commands, the service's queue is `reservations-service`. Use your own names.

## Dead letters on RabbitMQ {#rabbitmq}

RabbitMQ only shows a message by handing it out. So the command takes every message in the queue, in blocks, and puts back those it doesn't change.

- **While it runs, nobody else sees the messages**, in the management UI for example. Another `bus failed` says that there may be more. With 100,000 of them, that's a few seconds.
- **If RabbitMQ crashes** during a replay or just after it, messages that were replayed or removed can be back in the dead letter queue. On a classic queue that can be every message of that run, even after the command exited with `0`, since RabbitMQ doesn't say when it has stored that they're gone. On a quorum queue, also in a cluster that loses the node that leads it, it's normally only the one `In doubt`. So list them again, and check whether they were handled, before you replay any a second time.
- **It changes the order of the queue.** Messages that are put back can end up behind others. The management UI's **Get messages** does that too, so don't go by a message's place in the queue. In the UI, only use an **Ack Mode** that says **requeue true**. The others delete what they show.

::: warning Looking can use up a delivery limit
A quorum queue can have a [delivery limit](/transports/rabbitmq#shared-dead-letter-queues), and RabbitMQ deletes a dead letter that goes over it. The queue that the bus makes has one of 1,000,000. One made in another way has 20 on RabbitMQ 4, and a policy can lower either.

- **Before 4.3**, each look counts. The command reads the limit first, for which it needs the transport's [`managementUrl`](/transports/rabbitmq#configuration), and refuses a queue with a limit under 1,000.
- **From 4.3**, only a look that's cut off counts, such as by a lost connection. The command stops with `RabbitMqDeadLetterQueueUnsafe` before a dead letter gets near the limit. Without a `managementUrl` it can't read that, so it stops at a message that was cut off 3 times. That can also be one that RabbitMQ moved itself, and the error has its `messageId`. Set `managementUrl` to go on. A queue with a limit of 1 or 2 always needs it. A message that was put directly in the dead letter queue with a high `x-delivery-count` of its own also stops the command.

To raise the limit:

```sh
rabbitmqctl set_policy dead-letters '^dead-letter$' '{"delivery-limit": 1000000}' --apply-to quorum_queues
```

A lower `x-delivery-limit` that the queue was declared with still wins. Then use a shovel.
:::

### Replay everything with a shovel {#rabbitmq-shovel}

If **only one service uses the dead letter queue**, a [shovel](https://www.rabbitmq.com/docs/shovel) can move all of it, also when there are more than you want to replay by the thousand. It's a plugin that comes with RabbitMQ but is off by default. Run these commands where the broker runs. If that's a container, open a shell in it with `docker exec -it <container> bash` first.

1. Run `bus failed list`, and check that it left none alone.
2. Enable the plugin. This needs no restart, and only has to be done once:

   ```sh
   rabbitmq-plugins enable rabbitmq_shovel
   ```

3. Move the messages:

   ```sh
   rabbitmqctl set_parameter shovel replay '{
     "src-protocol": "amqp091",
     "src-uri": "amqp://",
     "src-predeclared": true,
     "src-queue": "reservations-service-dead-letter",
     "src-delete-after": "queue-length",
     "dest-protocol": "amqp091",
     "dest-uri": "amqp://",
     "dest-predeclared": true,
     "dest-queue": "reservations-service"
   }'
   ```

4. Check that it's done. The shovel removes itself, so this lists nothing:

   ```sh
   rabbitmqctl shovel_status
   ```

   If it still lists `replay`, remove that with `rabbitmqctl clear_parameter shovel replay`, or it can move messages later on. When it's `terminated`, a queue name is wrong and nothing was moved.

- **On another virtual host**, such as `prod`, add `-p prod` to `set_parameter` and `clear_parameter`, and change both URIs to `amqp:///prod`.
- **On RabbitMQ 3.13**, leave out the two `predeclared` lines, which it doesn't know. Check the names first: without those, it creates a queue that's missing and moves the messages there.
- **Keep `"queue-length"`**, which moves the messages that were there at the start. A number, such as `1`, moves that many from the front, which may not be those you looked at.
- **If the broker restarts** before it's done, no message is lost, but some can be delivered twice.

## Dead letters on Amazon SQS {#amazon-sqs}

SQS only shows a message by handing it out, which hides it from others for a while.

- **It hides the messages it reads for up to 5 minutes**, and shows them again when it ends. If it's killed, they come back after that time. Nothing is deleted.
- **It can miss a message** that someone else is looking at, in the console for example. It then says that there may be more. SQS' counts can be a minute behind, so it can also say that just after messages were replayed or removed. Run it again a little later.
- **A message is only changed within 4 minutes** of when it was read, while it's still hidden. If a replay takes longer, it stops with `SqsDeadLetterHeldTooLong`, and the rest stay dead letters. Run it again for those. A look stops after 4 minutes too, and says that there may be more.
- **It needs `sqs:DeleteMessage` to replay.** SQS can't tell beforehand whether that's missing, so each try without it leaves a copy in the service's queue, and says that one is in doubt.
- **It refuses a FIFO queue**, and a dead letter queue that has a redrive policy itself, since looking could move its messages on. Use a redrive for those.

All of this also works for a service on [AWS Lambda](/transports/sqs-lambda).

### Replay everything with a redrive {#amazon-sqs-redrive}

If **only one service uses the dead letter queue**, SQS can move all of it. A [redrive](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html) can't filter, so first check that `bus failed list` left none alone. Then start it, with the service queue as its destination:

```sh
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:us-east-1:123456789012:reservations-service-dead-letter \
  --destination-arn arn:aws:sqs:us-east-1:123456789012:reservations-service \
  --max-number-of-messages-per-second 10

aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:us-east-1:123456789012:reservations-service-dead-letter
```

- **Always give the destination.** In the console, choose **Redrive to custom destination**. The bus sends its dead letters to the queue itself, so SQS doesn't know which queue they came from, and otherwise fails with `CouldNotDetermineMessageSource`.
- **If it's `COMPLETED` but moved none**, or too few, someone was looking at the messages, which hides them. Wait until they're back, and start it again.
- **Fix the cause first.** A message that fails again while the redrive is still running may be moved again. `aws sqs cancel-message-move-task` stops it, and what it has moved stays moved.
- **A message may get fewer attempts.** The bus counts them from SQS' receive count, and AWS doesn't say whether that starts again after a redrive. With `bus failed` it does, since that sends a new message.
- The limit of 10 a second keeps a replay from flooding the service. It can be up to 500.

### Permissions for a redrive {#amazon-sqs-permissions}

`sqs:StartMessageMoveTask`, `sqs:ListMessageMoveTasks`, `sqs:CancelMessageMoveTask`, `sqs:ReceiveMessage`, `sqs:DeleteMessage` and `sqs:GetQueueAttributes` on the dead letter queue, and `sqs:SendMessage` on the service queue. With [KMS keys](/transports/amazon-sqs#encryption), also `kms:Decrypt` and `kms:GenerateDataKey`. Those for `bus failed` are [above](#permissions).

## Dead letters on Azure Service Bus {#azure-service-bus}

The dead letter queue is a queue of its own. It isn't the `$DeadLetterQueue` that Service Bus gives each queue, since the bus has those forwarded to its own.

`bus failed` doesn't work on Azure Service Bus yet. This script does the same:

```sh
# Look: prints each message's id, service, body and failure
node dead-letters.mts list

# Replay one message of a service, or delete it
node dead-letters.mts replay reservations-service <id>
node dead-letters.mts delete reservations-service <id>

# Replay all of that service's messages
node dead-letters.mts replay reservations-service all
```

Save it as `dead-letters.mts` in an empty folder, outside your projects, and run it there with Node.js 24. It reads the queue `dead-letter`. For another, set `DEAD_LETTER_QUEUE` to its name. Install the client in that folder, and set a connection string that can listen and send:

```sh
npm init -y
npm i @azure/service-bus
export SERVICE_BUS_CONNECTION_STRING='Endpoint=sb://…'
```

<<< @/snippets/azure-service-bus-dead-letters.ts#script

- `id` is the message's sequence number in the dead letter queue. `list` only peeks, so it changes nothing, however often you run it.
- `all` means the messages that are there when it starts, so the service can keep running.
- **If a replay is interrupted**, no message is lost, but one can be in both queues: the message after the last one that it printed. Replaying it again then handles it twice.
- `delete` prints a message before it deletes it, so keep the output.

**A replay or delete puts back the messages that were in front of yours**, in the same place. Service Bus counts that as a delivery of each, and moves a message out of the dead letter queue, into its `$DeadLetterQueue`, when it reaches the `maxDeliveryCount` of 10. The script stops before that, without changing anything. To go on, raise the limit, and set `MAX_DELIVERY_COUNT` to the same number:

```sh
az servicebus queue update --resource-group <group> --namespace-name <namespace> \
  --name dead-letter --max-delivery-count 1000
export MAX_DELIVERY_COUNT=1000
```

In the Azure portal, **Service Bus Explorer** on the queue's page shows the messages too. Use its **Peek Mode**: in **Receive Mode**, `ReceiveAndDelete` deletes what it shows. **Re-send selected messages** sends a copy to the queue you're looking at, not to the service, so it doesn't replay a dead letter.

If Service Bus refuses a message as too large when you replay it in another way, remove its `bus-failure`, `DeadLetterReason` and `DeadLetterErrorDescription` properties, as the script does.

**A message that you expect but isn't there** may not have been forwarded, such as when the dead letter queue was full or deleted. It's then in the [transfer dead letter queue](/transports/azure-service-bus#retries-and-dead-lettering) of the service's queue.

## Dead letters on Redis {#redis}

Each queue has its own dead letters, in the stream `bus:{<queue>}:dead-letter`. If you set the transport's `keyPrefix`, replace `bus` with it.

`bus failed` moves each message in one step, so a replay that's interrupted never leaves one in both.

To look at a message itself, pass the id from `bus failed list` twice:

```sh
redis-cli XRANGE 'bus:{reservations-service}:dead-letter' 1798600644639-0 1798600644639-0
```

To delete **all** of the service's:

```sh
redis-cli DEL 'bus:{reservations-service}:dead-letter'
```

## Dead letters on NATS {#nats}

The dead letters of every service are in one stream, `bus-dead-letters`, and each service's have a subject of their own, `bus.dead-letter.<queue>`. If you set the transport's `prefix`, replace `bus` with it.

To count them, and to look at one by the id from `bus failed list`, use the [`nats` CLI](https://github.com/nats-io/natscli):

```sh
nats stream subjects bus-dead-letters
nats stream get bus-dead-letters 12
```

To delete **all** of one service's:

```sh
nats stream purge bus-dead-letters --subject bus.dead-letter.reservations-service
```

`bus failed` copies a message to the service's queue before it deletes the dead letter. If a replay is interrupted in between, replay it again: NATS drops the second copy within two minutes of the first. After that, the service gets the message twice.

## Dead letters on Postgres {#postgres}

With the [Postgres transport](/transports/postgres), dead letters are rows of the `transport_dead_letters` table, in the transport's `schemaName`. Here that's `bus`. `bus failed` moves each in one statement. In SQL, you can also see what's in a message, and move more than 1,000 at once.

### Look {#postgres-look}

```sql
select id, failed_at, body,
  failure->'error'->>'name' as error, failure->'error'->>'message' as message
from bus.transport_dead_letters,
  cast(headers->>'bus-failure' as jsonb) as failure
where queue = 'reservations-service'
order by failed_at;
```

### Replay {#postgres-replay}

To replay one message, add `and id = '<id>'` after the `where`. **Without it, all of the queue's are replayed.** Either way it's one statement, so a message is never lost or in both tables:

```sql
with redriven as (
  delete from bus.transport_dead_letters
  where queue = 'reservations-service'
  returning queue, body, attributes, headers
)
insert into bus.transport_messages (queue, body, attributes, headers, visible_at)
select queue, body, attributes, headers - 'bus-failure', now()
from redriven;
```

### Delete {#postgres-delete}

One message, or those older than 30 days:

```sql
delete from bus.transport_dead_letters where id = '<id>';

delete from bus.transport_dead_letters
where queue = 'reservations-service' and failed_at < now() - interval '30 days';
```

## A message that isn't in any queue

A message can also be missing because it was never sent. With the outbox or delayed delivery, it then waits in the database, and the bus keeps trying: see [When sending fails](/guide/delayed-delivery#when-sending-fails).

If the bus [parks messages](/guide/delayed-delivery#parked-messages) that the transport keeps refusing, it has stopped trying those. This lists them, with the reason:

```sh
npx bus failed list dist/bus-configuration.js --export busConfiguration --source stored
```

With `--source stored`, `bus failed` is for messages that wait in the database to be sent. [Listing, replaying and removing them](/guide/delayed-delivery#listing-replaying-and-removing-them) has more about it, and [what to check first](/guide/delayed-delivery#before-you-replay-or-remove-a-message).

## See also

- [Retries and dead letters](/guide/recoverability), to change how often a message is tried, and which errors aren't worth retrying
- [Monitoring and scaling](/guide/scaling-and-monitoring#what-to-alert-on), to be told about the next one
- [When things fail](/tutorial/failures) in the tutorial, to practise on RabbitMQ
