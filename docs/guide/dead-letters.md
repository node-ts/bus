---
title: Handling dead letters
description: What to do when a message is in the dead letter queue. Find it, read why it failed, fix the cause, then replay or delete it, on each broker.
---

# Handling dead letters

A message in a dead letter queue failed every attempt, and waits there for someone to replay or delete it. Other messages are still handled. This page is for when you've found one: how to read why it failed, and the commands for your broker.

1. **Look at it**, with the commands for [RabbitMQ](#rabbitmq), [Amazon SQS](#amazon-sqs), [Azure Service Bus](#azure-service-bus), [Redis](#redis) or [Postgres](#postgres). Its `bus-failure` says [why it failed](#why-it-failed).
2. **Fix the cause**, and deploy the fix. If a dependency was down, check that it's back. A message that's replayed before that fails again, and comes back.
3. **[Decide](#replay-or-delete)** whether to replay or delete it, then do it with the commands for your broker.

You usually have time. Amazon SQS and Redis delete dead letters after 14 days by default, and RabbitMQ and Postgres keep them until you remove them.

If there are many, look at one first. Messages that failed for the same reason can be replayed together.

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
| `MessageAbandoned`                             | The message was delivered again and again without being settled, so it may [crash the process](/guide/recoverability#messages-that-never-finish) or take too long | Find out why the process stopped just before `failedAt`. The message may have been handled, so check that before you replay it                                                              |
| `ReceivedMessageSchemaMismatch`                | The message doesn't match its schema                                                                                                                              | [Run the schema on it](/guide/messages/schemas#when-a-message-doesn-t-match) to see why. Fix the schema and replay, or fix the sender and delete the message                                |
| `FailMessageRequested`                         | A handler or middleware called `failMessage()`                                                                                                                    | Find out why in that code. It fails again unless the reason is gone                                                                                                                         |
| `ReceivedMessageInvalid`, `SnsEnvelopeMissing` | The message can't be read, so something other than a bus probably sent it                                                                                         | Fix the sender, and delete it                                                                                                                                                               |
| `EndpointNotFound`, `ReturnAddressInvalid`     | The handler replied to a queue that doesn't exist or can't be used                                                                                                | Fix the [return address](/guide/workflows/request-reply#the-return-address) of the service that sent the request                                                                            |
| `MessageNotSendable`                           | The handler sent a message that the broker would refuse                                                                                                           | The error names the message and the attribute. [Change it where it's set](/guide/message-attributes/sticky-attributes#attributes-the-broker-refuses)                                        |

**Without a `bus-failure`**, the broker moved the message itself, after it was delivered too many times without being settled. That happens on Amazon SQS and Azure Service Bus, and means the same as `MessageAbandoned`: a crash, or a handler that takes longer than the [time it has](/guide/long-running-processes).

[Failure metadata](/guide/recoverability#failure-metadata) describes each field, and how to read it from code.

## Replay or delete a dead letter {#replay-or-delete}

**Replay** a message when its work still has to be done. It goes to the back of the service's queue with the attributes and `messageId` it had, and gets all its attempts again. Before you do:

- **Check that it's still wanted.** Hours later, an old command can do harm, such as charging for an order that was cancelled since.
- **Check what its handlers did before they failed.** What they wrote to your own database, or did in another system, isn't undone, unless it was written in the [outbox](/guide/outbox)'s transaction. If they aren't [idempotent](/guide/message-attributes/message-id), it happens again.
- **Replay one first**, and see that it's handled. Then replay the rest.

With `withOutbox()`, a message that the service has already handled is [skipped](/guide/outbox#the-inbox), so replaying one twice is safe for 7 days.

**Delete** a message when its work is done, or shouldn't be done any more. That can't be undone, so save what it says first if someone may ask for it.

In the commands below, the service's queue is `reservations-service`. Use your own names.

## RabbitMQ

The dead letter queue is the transport's `deadLetterQueueName`. Run the `rabbitmqctl` commands where the broker runs. If that's a container, open a shell in it with `docker exec -it <container> bash` first.

### Look {#rabbitmq-look}

```sh
rabbitmqctl -q list_queues name messages
```

To read the messages, open the queue in the management UI and choose **Get messages**. Leave **Ack Mode** at one that says **requeue true**, or the messages are deleted. `bus-failure` is under **headers**.

Or use its API, with [jq](https://jqlang.org) to make it readable. `%2F` is the default virtual host:

```sh
curl -s -u guest:guest -H 'content-type: application/json' \
  -d '{"count": 10, "ackmode": "ack_requeue_true", "encoding": "auto"}' \
  http://localhost:15672/api/queues/%2F/reservations-service-dead-letter/get |
  jq '.[] | {message: .payload, failure: (.properties.headers["bus-failure"] // "null" | fromjson)}'
```

### Replay {#rabbitmq-replay}

Move the messages with a [shovel](https://www.rabbitmq.com/docs/shovel), a plugin that comes with RabbitMQ but is off by default.

1. Enable it. This needs no restart, and only has to be done once:

   ```sh
   rabbitmq-plugins enable rabbitmq_shovel
   ```

2. Move the first message. For all of them, change `1` to `"queue-length"`, with the quotes:

   ```sh
   rabbitmqctl set_parameter shovel replay '{
     "src-protocol": "amqp091",
     "src-uri": "amqp://",
     "src-predeclared": true,
     "src-queue": "reservations-service-dead-letter",
     "src-delete-after": 1,
     "dest-protocol": "amqp091",
     "dest-uri": "amqp://",
     "dest-predeclared": true,
     "dest-queue": "reservations-service"
   }'
   ```

3. Check that it's done. The shovel removes itself, so this lists nothing:

   ```sh
   rabbitmqctl shovel_status
   ```

   If it lists `replay` as `terminated`, a queue name is wrong and nothing was moved. Remove it with `rabbitmqctl clear_parameter shovel replay` and start again.

- **On another virtual host**, such as `prod`, add `-p prod` to `list_queues`, `set_parameter`, `clear_parameter` and `purge_queue`, and change both URIs to `amqp:///prod`.
- **On RabbitMQ 3.13**, leave out the two `predeclared` lines, which it doesn't know. Check the names first: without those, it creates a queue that's missing and moves the messages there.
- **The service can keep running.** With `"queue-length"`, only the messages that were there at the start are moved, so one that fails again isn't moved twice.
- **If the broker restarts** before it's done, no message is lost, but some can be delivered twice.

### Delete {#rabbitmq-delete}

RabbitMQ can only delete from the front of a queue, so replay or delete the messages in the order you see them. To delete the first one, repeat the `curl` command with `"count": 1` and `"ackmode": "ack_requeue_false"`, which prints it too. To delete all of them:

```sh
rabbitmqctl purge_queue reservations-service-dead-letter
```

## Amazon SQS

The dead letter queue is the transport's `deadLetterQueueName`, or `dlq` if it isn't set. These commands also work for a service on [AWS Lambda](/transports/sqs-lambda).

### Look {#amazon-sqs-look}

```sh
DEAD_LETTERS=$(aws sqs get-queue-url --queue-name reservations-service-dead-letter --query QueueUrl --output text)

aws sqs receive-message --queue-url "$DEAD_LETTERS" --max-number-of-messages 10 \
  --visibility-timeout 60 --message-attribute-names bus-failure > dead-letters.json

jq '.Messages[] | {message: (try (.Body | fromjson.Message) // .Body), failure: (.MessageAttributes["bus-failure"].StringValue // "null" | fromjson)}' dead-letters.json
```

This hides the messages from everyone else for 60 seconds. One call returns up to 10, and can return fewer than there are. The message is inside the `Body`, an envelope that SNS adds.

### Replay {#amazon-sqs-replay}

To replay all of them, start a [redrive](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html) with the service queue as its destination:

```sh
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:us-east-1:123456789012:reservations-service-dead-letter \
  --destination-arn arn:aws:sqs:us-east-1:123456789012:reservations-service \
  --max-number-of-messages-per-second 10

aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:us-east-1:123456789012:reservations-service-dead-letter
```

**Always give the destination.** In the console, choose **Redrive to custom destination**. The bus sends its dead letters to the queue itself, so SQS doesn't know which queue they came from, and otherwise fails with `CouldNotDetermineMessageSource`.

The limit of 10 a second keeps a replay from flooding the service. It can be up to 500. `aws sqs cancel-message-move-task` stops a redrive.

The bus counts a message's attempts from SQS' receive count, and AWS doesn't say whether that starts again after a redrive, so a message may get fewer attempts. Looking at the service queue's messages in the console counts as receiving them too.

To replay only the first message in `dead-letters.json`, send its body to the service queue, then delete it within the 60 seconds:

```sh
QUEUE=$(aws sqs get-queue-url --queue-name reservations-service --query QueueUrl --output text)

aws sqs send-message --queue-url "$QUEUE" \
  --message-body "$(jq -r '.Messages[0].Body' dead-letters.json)" &&
  aws sqs delete-message --queue-url "$DEAD_LETTERS" \
    --receipt-handle "$(jq -r '.Messages[0].ReceiptHandle' dead-letters.json)"
```

### Delete {#amazon-sqs-delete}

The last command, `delete-message`, deletes one message. To delete all of them:

```sh
aws sqs purge-queue --queue-url "$DEAD_LETTERS"
```

### Permissions {#amazon-sqs-permissions}

A redrive needs `sqs:StartMessageMoveTask`, `sqs:ListMessageMoveTasks`, `sqs:CancelMessageMoveTask`, `sqs:ReceiveMessage`, `sqs:DeleteMessage` and `sqs:GetQueueAttributes` on the dead letter queue, and `sqs:SendMessage` on the service queue. With [KMS keys](/transports/amazon-sqs#encryption), it also needs `kms:Decrypt` and `kms:GenerateDataKey`. `purge-queue` needs `sqs:PurgeQueue`.

## Azure Service Bus

The dead letter queue is a queue of its own, the transport's `deadLetterQueueName`, or `dead-letter` if it isn't set. It isn't the `$DeadLetterQueue` that Service Bus gives each queue, since the bus has those forwarded to its own.

You can look at it with **Service Bus Explorer** in the Azure portal, on the page of the queue. Or save this script as `dead-letters.mts`, next to a `package.json` whose dependencies include `@azure/service-bus`, and change the queue's name:

<<< @/snippets/azure-service-bus-dead-letters.ts#script

Set `SERVICE_BUS_CONNECTION_STRING` to one that can listen and send, then run it with Node.js 24:

```sh
# Look at the first 10
node dead-letters.mts list 10

# Replay the first one, or delete it
node dead-letters.mts replay 1
node dead-letters.mts delete 1
```

It works from the oldest message on. To replay or delete all of them, pass how many there are.

If Service Bus refuses a message as too large when you replay it in another way, remove its `bus-failure`, `DeadLetterReason` and `DeadLetterErrorDescription` properties, as the script does.

**A message that you expect but isn't there** may not have been forwarded, such as when the dead letter queue was full or deleted. It's then in the [transfer dead letter queue](/transports/azure-service-bus#retries-and-dead-lettering) of the service's queue.

## Redis

Each queue has its own dead letters, in the stream `bus:{<queue>}:dead-letter`. If you set the transport's `keyPrefix`, replace `bus` with it.

### Look {#redis-look}

```sh
redis-cli XLEN 'bus:{reservations-service}:dead-letter'
redis-cli XRANGE 'bus:{reservations-service}:dead-letter' - + COUNT 10
```

Each entry starts with its id, such as `1798600644639-0`, followed by the message's `body` and its `bus-failure`.

### Replay {#redis-replay}

Save this as `redrive.lua`:

```lua
-- Moves the dead letters back to the queue, or only the one whose id is given
local id = ARGV[1]
local entries = redis.call('XRANGE', KEYS[1], id or '-', id or '+', 'COUNT', 1000)
for _, entry in ipairs(entries) do
  local fields = {}
  for i = 1, #entry[2], 2 do
    if entry[2][i] ~= 'bus-failure' then
      fields[#fields + 1] = entry[2][i]
      fields[#fields + 1] = entry[2][i + 1]
    end
  end
  redis.call('XADD', KEYS[2], '*', unpack(fields))
  redis.call('XDEL', KEYS[1], entry[1])
end
return #entries
```

To replay one message, give its id after a comma with a space on each side. Without one, it moves up to 1,000 at a time, so run it until it returns 0:

```sh
redis-cli --eval redrive.lua 'bus:{reservations-service}:dead-letter' 'bus:{reservations-service}:queue' , 1798600644639-0

redis-cli --eval redrive.lua 'bus:{reservations-service}:dead-letter' 'bus:{reservations-service}:queue'
```

### Delete {#redis-delete}

One message, or all of them:

```sh
redis-cli XDEL 'bus:{reservations-service}:dead-letter' 1798600644639-0

redis-cli DEL 'bus:{reservations-service}:dead-letter'
```

## Postgres

With the [Postgres transport](/transports/postgres), dead letters are rows of the `transport_dead_letters` table, in the transport's `schemaName`. Here that's `bus`.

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

To replay one message, add `and id = '<id>'` after the `where`. Without it, all of the queue's are replayed:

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

## See also

- [Retries and dead letters](/guide/recoverability), to change how often a message is tried, and which errors aren't worth retrying
- [Monitoring and scaling](/guide/scaling-and-monitoring#what-to-alert-on), to be told about the next one
- [When things fail](/tutorial/failures) in the tutorial, to practise on RabbitMQ
