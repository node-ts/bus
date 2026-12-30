---
title: Handling dead letters
description: What to do when a message is in the dead letter queue. Find out whose it is and why it failed, fix the cause, then replay or delete it, on each broker.
---

# Handling dead letters

A message in a dead letter queue failed every attempt, and waits there for someone to replay or delete it. Other messages are still handled. This page is for when you've found one: how to tell whose it is and why it failed, and the commands for your broker.

1. **Look at it**, with the commands for [RabbitMQ](#rabbitmq), [Amazon SQS](#amazon-sqs), [Azure Service Bus](#azure-service-bus), [Redis](#redis) or [Postgres](#postgres). It says [whose message it is](#shared-queues), and [why it failed](#why-it-failed). Looking is safe, apart from what your broker's section warns about.
2. **Fix the cause**, and deploy the fix. If a dependency was down, check that it's back. A message that's replayed before that fails again, and comes back.
3. **[Decide](#replay-or-delete)** whether to replay or delete it, then do it with the commands for your broker.

How long you have depends on the broker:

- **Amazon SQS** deletes a dead letter after 14 days by default. For one without a `bus-failure`, which SQS moved itself, the 14 days count from when the message was first sent, not from when it failed.
- **Redis** deletes them after 14 days by default.
- **RabbitMQ, Azure Service Bus and Postgres** keep them until you remove them, unless you gave the queue a time limit.

If there are many, look at one first. Messages that failed for the same reason can be replayed together.

## Whose message is it? {#shared-queues}

On RabbitMQ, Amazon SQS and Azure Service Bus, **services share one dead letter queue** unless each has [its own](/guide/deploying#naming-queues): `dlq` on SQS, and `dead-letter` on the other two. An event that two services handle can be in there twice, once for each. Postgres and Redis keep each service's apart.

Each message has to go back to the service that failed on it. That's the `endpoint` in its `bus-failure`, which is the name of that service's queue. The scripts below print it as `service`, and only touch the messages of the service that you name. They get it from the broker for a message without a `bus-failure`.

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

**Without a `bus-failure`**, the broker moved the message itself, after it was delivered too many times without being settled. That happens on Amazon SQS and Azure Service Bus, and means the same as `MessageAbandoned`: a crash, or a handler that takes longer than the [time it has](/guide/long-running-processes#how-long-a-handler-can-take), 5 minutes by default. One that hangs each time gets there after about 80 minutes on Amazon SQS.

[Failure metadata](/guide/recoverability#failure-metadata) describes each field, and how to read it from code.

## Replay or delete a dead letter {#replay-or-delete}

**Replay** a message when its work still has to be done. It goes to the back of the service's queue, behind newer messages, with the attributes and `messageId` it had. It gets all its attempts again, except perhaps after an [SQS redrive](#amazon-sqs-redrive). Before you do:

- **Check that it's still wanted.** Hours later, an old command can do harm, such as charging for an order that was cancelled since.
- **Check what its handlers did before they failed.** What they wrote to your own database, or did in another system, isn't undone, unless it was written in the [outbox](/guide/outbox)'s transaction. If they aren't [idempotent](/guide/message-attributes/message-id), it happens again.
- **Check that order doesn't matter.** What was sent after it has probably been handled already, so an old update can overwrite a newer one.
- **Replay one first**, and see that it's handled. Then replay the rest.

With `withOutbox()`, a message that the service has already handled is [skipped](/guide/outbox#the-inbox), so replaying one twice is safe for 7 days.

**Delete** a message when its work is done, or shouldn't be done any more. That can't be undone, so save what it says first if someone may ask for it.

In the commands below, the service's queue is `reservations-service`. Use your own names.

## The script for RabbitMQ, SQS and Azure {#the-script}

These brokers have no command that picks one message out of a queue. They only give out messages in turn. So each has a script below, which takes what's in the queue, changes the messages you name, and puts the others back. The commands are the same for all three:

```sh
# Look: prints each message's id, service, body and failure
node dead-letters.mts list

# Replay one message of a service, or delete it
node dead-letters.mts replay reservations-service <id>
node dead-letters.mts delete reservations-service <id>

# Replay all of that service's messages
node dead-letters.mts replay reservations-service all
```

Save it as `dead-letters.mts` in an empty folder, outside your projects, and run it there with Node.js 24, on a machine that can reach the broker. It reads the default dead letter queue. For another, set `DEAD_LETTER_QUEUE` to its name.

- **The service can keep running.** `all` means the messages that are there when it starts, so one that fails again isn't replayed twice.
- **If a replay is interrupted**, such as by a lost connection, no message is lost, but one can be in both queues. If `list` still shows the message after the last one that it printed, that service may have been sent it already. Replaying it again then handles it twice.
- **A deleted message can't be got back.** `delete` prints it first, so keep the output.
- **Run it once at a time.** While it runs, nobody else sees the messages that it holds, in another `list` or in the broker's own pages.

## Dead letters on RabbitMQ {#rabbitmq}

Install the client in the script's folder, and set the address of the broker. For another virtual host than the default, end it with the name, such as `/prod`:

```sh
npm init -y
npm i amqplib
export RABBITMQ_URL='amqp://guest:guest@localhost'
```

<<< @/snippets/rabbitmq-dead-letters.ts#script

`id` is the `messageId`, so the copies of an event that two services failed on have the same one. That's why the script needs the service too.

**Looking changes the order of the queue.** Messages that are put back can end up behind others, whether you look with this script or with **Get messages** in the management UI. So don't go by a message's place in the queue, as the UI and a shovel do: what was first when you looked may not be first any more. In the UI, only use an **Ack Mode** that says **requeue true**. The others delete what they show.

::: warning If you made the dead letter queue yourself
A quorum queue without a [delivery limit](/transports/rabbitmq#shared-dead-letter-queues) of its own has one of 20 on RabbitMQ 4, and deletes a message that goes over it. Before 4.3, each look counts towards it. From 4.3, only one that's cut off does. This shows the queue's arguments:

```sh
rabbitmqctl -q list_queues name type arguments policy messages
```

If it's a `quorum` queue with neither an `x-delivery-limit` nor a policy, set one before you look:

```sh
rabbitmqctl set_policy dead-letters '^dead-letter$' '{"delivery-limit": 1000000}' --apply-to quorum_queues
```

The queue that the bus makes has a limit of 1,000,000.
:::

### Replay everything with a shovel {#rabbitmq-shovel}

If **only one service uses the dead letter queue**, a [shovel](https://www.rabbitmq.com/docs/shovel) can move all of it, without Node.js. It's a plugin that comes with RabbitMQ but is off by default. Run these commands where the broker runs. If that's a container, open a shell in it with `docker exec -it <container> bash` first.

1. Look at the queue with the script or the management UI, and check that the `endpoint` of every message is the service you're replaying to.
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

Install the client in the script's folder. It uses the credentials and region that the AWS CLI does:

```sh
npm init -y
npm i @aws-sdk/client-sqs
export AWS_REGION=us-east-1
```

<<< @/snippets/amazon-sqs-dead-letters.ts#script

`id` is the one that SQS gave the message. The message itself is inside the `body`, an envelope that SNS adds.

- **It hides the messages it reads for up to 5 minutes**, and shows them again when it ends. If you stop it halfway, they come back after that time. Nothing is deleted.
- **`list` can miss a message** that someone else is looking at, in the console for example. Run it again a little later if you expect more.
- **It's for standard queues.** On a FIFO queue it only sees some of the messages, and SQS refuses what it sends. Use a redrive there.

All of this also works for a service on [AWS Lambda](/transports/sqs-lambda).

### Replay everything with a redrive {#amazon-sqs-redrive}

If **only one service uses the dead letter queue**, SQS can move all of it. A [redrive](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-dead-letter-queue-redrive.html) can't filter, so first check with `list` that the `service` of every message is the one you're replaying to. Then start it, with the service queue as its destination:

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
- **A message may get fewer attempts.** The bus counts them from SQS' receive count, and AWS doesn't say whether that starts again after a redrive. With the script it does, since that sends a new message.
- The limit of 10 a second keeps a replay from flooding the service. It can be up to 500.

### Permissions {#amazon-sqs-permissions}

- **The script** needs `sqs:GetQueueUrl`, `sqs:ReceiveMessage`, `sqs:ChangeMessageVisibility` and `sqs:DeleteMessage` on the dead letter queue, and `sqs:GetQueueUrl` and `sqs:SendMessage` on the service queue.
- **A redrive** needs `sqs:StartMessageMoveTask`, `sqs:ListMessageMoveTasks`, `sqs:CancelMessageMoveTask`, `sqs:ReceiveMessage`, `sqs:DeleteMessage` and `sqs:GetQueueAttributes` on the dead letter queue, and `sqs:SendMessage` on the service queue.
- With [KMS keys](/transports/amazon-sqs#encryption), both also need `kms:Decrypt` and `kms:GenerateDataKey`.

## Dead letters on Azure Service Bus {#azure-service-bus}

The dead letter queue is a queue of its own. It isn't the `$DeadLetterQueue` that Service Bus gives each queue, since the bus has those forwarded to its own.

Install the client in the script's folder, and set a connection string that can listen and send:

```sh
npm init -y
npm i @azure/service-bus
export SERVICE_BUS_CONNECTION_STRING='Endpoint=sb://…'
```

<<< @/snippets/azure-service-bus-dead-letters.ts#script

`id` is the message's sequence number in the dead letter queue. `list` only peeks, so it changes nothing, however often you run it.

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
if redis.call('EXISTS', KEYS[2]) == 0 then
  return redis.error_reply('Nothing was moved: there is no queue ' .. KEYS[2])
end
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

To replay one message, give its id after a comma **with a space on each side**. Without an id, it replays all of them, up to 1,000 at a time. It prints how many it moved. If there were more than 1,000, run it again:

```sh
redis-cli --eval redrive.lua 'bus:{reservations-service}:dead-letter' 'bus:{reservations-service}:queue' , 1798600644639-0

redis-cli --eval redrive.lua 'bus:{reservations-service}:dead-letter' 'bus:{reservations-service}:queue'
```

### Delete {#redis-delete}

One message, or **all** of the service's. Look at them first, since neither prints what it deletes:

```sh
redis-cli XDEL 'bus:{reservations-service}:dead-letter' 1798600644639-0

redis-cli DEL 'bus:{reservations-service}:dead-letter'
```

## Dead letters on Postgres {#postgres}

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

`bus failed` is only for messages that wait in the database to be sent. It doesn't read the dead letter queue. [Listing, replaying and removing them](/guide/delayed-delivery#listing-replaying-and-removing-them) has its other commands, and [what to check first](/guide/delayed-delivery#before-you-replay-or-remove-a-message).

## See also

- [Retries and dead letters](/guide/recoverability), to change how often a message is tried, and which errors aren't worth retrying
- [Monitoring and scaling](/guide/scaling-and-monitoring#what-to-alert-on), to be told about the next one
- [When things fail](/tutorial/failures) in the tutorial, to practise on RabbitMQ
