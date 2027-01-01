---
title: RabbitMQ
titleTemplate: ':title in Node.js and TypeScript | @node-ts/bus'
description: Send events and commands between TypeScript services on RabbitMQ, with retries and dead letters, using @node-ts/bus-rabbitmq.
---

# RabbitMQ

[RabbitMQ](https://www.rabbitmq.com/) is an AMQP message broker. `@node-ts/bus-rabbitmq` routes each message through an exchange of its own, and retries failed messages after the delay your [recoverability policy](/guide/recoverability) chooses, with no broker plugins. It runs on RabbitMQ 3.13 and 4.x. `bus provision` declares its exchanges and queues at deploy time. This page covers installing, configuring and provisioning it.

<PackageBadge pkg="bus-rabbitmq" />

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-rabbitmq @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-rabbitmq @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-rabbitmq @node-ts/bus-core
```

:::

Configure a `RabbitMqTransport` and pass it to the bus configuration:

<<< @/snippets/rabbitmq.ts

## Configuration

| Option                | Default       | Description                                                                                                                              |
| --------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`           |               | The service queue to read messages from.                                                                                                 |
| `connectionString`    |               | An AMQP connection string, such as `amqp://guest:guest@localhost`.                                                                       |
| `deadLetterQueueName` | `dead-letter` | Where messages go once they're out of attempts. Every service shares the default, so give each its own.                                  |
| `queueType`           | `quorum`      | The type of the queues it declares: `quorum` or `classic`. See [Queue types](#queue-types).                                              |
| `persistentMessages`  | `true`        | Whether messages survive a broker restart.                                                                                               |
| `managementUrl`       |               | The URL of the management API, such as `http://rabbitmq:15672`. Used by [pruning](#pruning) and [`bus failed`](#replaying-dead-letters). |
| `connectionRecovery`  | enabled       | How to reconnect when the connection or channel is lost: exponential backoff from 100 ms to 30 s, retrying forever.                      |

When the connection is lost, the transport reconnects and carries on consuming. With `withAutoProvision()`, it declares its topology again first. Messages that were being handled are redelivered by the broker. `connectionRecovery` takes `enabled`, `initialDelay`, `maxDelay`, `factor`, `jitter` and `maxRetries`, [described in the API reference](/api/bus-rabbitmq/interfaces/RabbitMqConnectionRecoveryConfiguration). The first connection, at `initialize()`, isn't retried: it fails straight away if the broker can't be reached or refuses the user, with an error that says where it tried to connect and which setting to check, and you can call `initialize()` again. Once recovery gives up after `connectionRecovery.maxRetries` attempts, sending and publishing throw `RabbitMqConnectionRecoveryFailed`.

A broker that stops answering without closing the connection, such as one whose host is gone, is only noticed once it misses its heartbeats. RabbitMQ asks for one every 60 seconds, so that takes about three minutes. For [`bus.health()`](/guide/health-checks#how-soon-it-notices) and the reconnect to come sooner, add `?heartbeat=10` to the `connectionString`.

Messages are sent on a channel of their own, so one that RabbitMQ refuses doesn't disturb the messages being handled. [Publisher confirms](#publisher-confirms) covers what happens to messages being sent when the connection is lost.

When the bus stops, the transport cancels its consumer and returns the messages it had received but not started handling to the queue, so another instance can take them straight away. [Stopping while messages are being sent](#stopping-while-messages-are-being-sent) covers how long that can take.

## Running RabbitMQ locally

```sh
docker run -d -p 5672:5672 -p 15672:15672 rabbitmq:4.3-management
```

## Provisioning

The transport declares nothing when the service starts. Declare its topology at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. It provisions:

| Type                | Resource                                                                                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rabbitmq-exchange` | A durable fanout exchange for each message the bus handles, has message types for or lists with [`withSentMessages()`](/guide/provisioning#what-gets-provisioned), and each custom handler's `topicIdentifier`, and the `<queue>` direct exchange. With classic queues, `<queue>-retry` too |
| `rabbitmq-queue`    | The service queue, the dead letter queue and the 14 retry queues, each with its `durable` flag and exact `arguments`, such as `x-queue-type`, so other tooling can declare them from the plan. With classic queues, the legacy retry queue too                                              |
| `rabbitmq-binding`  | The service queue to the exchange of each message it handles and to `<queue>`. With classic queues, the dead letter and legacy retry queues to `<queue>-retry` too                                                                                                                          |

A send-only bus only declares the exchanges of its messages. Declaring is idempotent, but RabbitMQ rejects declaring an existing queue with different arguments, so a service or retry queue declared another way must match. A dead letter queue that exists is left as it is. Deploy credentials need the `configure` permission on every exchange and queue, `write` on the queues, and `read` on the queues and the exchanges they're bound to. With quorum queues they also need `write` on `amq.default`, the exchange that the service queue dead-letters through.

### Runtime permissions

Once provisioned, the service declares nothing, so it needs no `configure` permission. `bus provision --dry-run --permissions` prints the exact expressions for a bus, in the form `rabbitmqctl set_permissions` takes:

| Permission  | Matches                                                                                                                | Why                                                                                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `configure` | nothing (`^$`)                                                                                                         |                                                                                                |
| `write`     | `amq.default` and the exchange of each message, or every exchange for a scheduler                                      | sending and publishing, and retrying, dead-lettering and replying through the default exchange |
| `read`      | the service queue, and the dead letter and retry queues, whose names the `<queue>` and `<queue>-retry` exchanges share | consuming, and on RabbitMQ 4.3.1 or later, checking the queues and exchanges exist             |

At `initialize()` the transport checks the service, retry and dead letter queues, their exchanges and the exchange of each message it handles exist, with passive declares. Before sending to an exchange or a retry queue for the first time, it checks that exists too, so a message isn't silently dropped: RabbitMQ discards a message sent to a queue that doesn't exist. A send to a missing exchange throws `ResourcesNotProvisioned`. Bindings can't be checked without the management API, so they aren't. The exchanges of messages the bus only sends are checked at startup with [`withResourceVerification({ sentMessages: true })`](/guide/provisioning#checking-the-messages-a-bus-sends). Without it, a send-only bus checks nothing.

From RabbitMQ 4.3.1, a passive declare needs some permission on what it checks, which is why `read` covers the dead letter and retry queues and the `<queue>` and `<queue>-retry` exchanges. On an earlier broker, passive declares need no permission, so `read` can be narrowed to the service queue. When the user has no permission on something it checks, the transport throws `RabbitMqResourceCheckRefused`, naming it. `withResourceVerification(false)` turns off every check, at startup and before first use, so the transport needs no permission to check anything, and trusts that its exchanges and queues exist.

### Pruning

[`bus prune`](/guide/pruning) removes the service queue's bindings to exchanges the bus no longer handles, including the exchanges of custom handlers that were removed. AMQP can't list bindings, so the transport reads them from the management API, at `managementUrl`:

<<< @/snippets/rabbitmq-pruning.ts#configuration

The management API's user is the one in `managementUrl`, if it has one, and otherwise the one in `connectionString`, and the vhost is the one in `connectionString`. `managementUrl` and `connectionString` must point at the same broker: bindings are listed through one and removed through the other. Without a `managementUrl`, pruning throws `RabbitMqManagementUrlMissing`, and a request the API refuses throws `RabbitMqManagementRequestFailed`.

It only considers bindings shaped like the ones the transport makes: from a fanout exchange to the service queue, with an empty routing key and no arguments. Bindings from the default exchange or the queue's own `<queue>` exchange, bindings with a routing key or arguments, bindings from other kinds of exchange, and other queues' bindings are left as they are. A binding made by hand from a fanout exchange, with an empty routing key and no arguments, looks like the bus' own, so it's removed unless `--keep` names its exchange. When the queue doesn't exist, or isn't bound to the exchange of something the bus handles, pruning throws `PruneResourcesMissing` and unbinds nothing, unless it's run with `--allow-missing`. It unbinds over AMQP, each binding on a channel of its own, since the broker closes a channel whose unbind it refuses, so one refusal doesn't stop the rest. It never deletes an exchange or queue.

On top of provisioning's permissions, the deploy user needs:

| Permission                                    | Why                                                                           |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| the `management` tag, and access to the vhost | listing the service queue's bindings and each exchange's type through the API |
| `write` on the service queue                  | unbinding it, with `--apply`                                                  |
| `read` on the exchanges it's unbound from     | unbinding it, with `--apply`                                                  |

## Topology

For a service queue called `<queue>`, the transport declares:

- `<queue>`, the service queue. Each handled message's `$name` has a fanout exchange bound to it, as does each `topicIdentifier` of a [custom handler](/guide/messages/system-messages), and a direct exchange called `<queue>` routes retried messages back to it.
- `<queue>-retry-<n>ms`, durable queues that hold returned messages until their retry delay expires, then put them at the back of the service queue. There are 14: `<n>` is each power of four from 64 to 2³² milliseconds, so a short delay isn't stuck behind a long one. A message may wait up to four times its delay, or 64 ms if that's longer, but never less than its delay.
- the dead letter queue.
- `<queue>-retry`, only with `queueType: 'classic'`: a legacy retry exchange and queue that 1.x used, so messages already in them drain.

The [plan](/guide/provisioning#running-bus-provision) of `bus provision --dry-run` has each queue's type and arguments.

The number of failed attempts is kept in the `failedAttempts` message header. Dead-lettered messages have their [failure metadata](/guide/recoverability#failure-metadata) in a `bus-failure` header instead, so a [replayed](/guide/dead-letters#rabbitmq) message gets all its attempts again.

## Queue types

The transport declares [quorum queues](https://www.rabbitmq.com/docs/quorum-queues) by default. RabbitMQ replicates them across a cluster, and a broker that crashes or restarts doesn't lose [a retry that has just fallen due](#retries-and-broker-crashes).

On a single broker with several busy services, change [one setting](#late-retries-after-a-broker-restart), or some retries can arrive 3 minutes late after it restarts.

RabbitMQ can't change the type of a queue. If the service queue already exists as another type, provisioning throws `RabbitMqQueueMismatch` and changes nothing, so the version that's running carries on. **To upgrade a service from 1.x, set `queueType: 'classic'`**, which keeps its queue and the messages in it. Instances that still run 1.x can use the queue at the same time. [Moving to a new queue](#moving-to-a-new-queue) is optional.

On a virtual host whose default queue type is quorum, 1.x made quorum queues with settings that neither type matches, so the service has to move to a new queue.

Quorum queues need the `stream_queue` feature flag, which can be off on a cluster that was upgraded from an old version. If you add nodes to a cluster, [grow the queues](https://www.rabbitmq.com/docs/quorum-queues#replica-management) that exist onto them.

### Shared dead letter queues

The transport uses a dead letter queue that exists as it is, whatever its type, so services with different queue types can share one. If you declare a quorum one yourself, give it a high `x-delivery-limit`, as the transport does. Looking at a message counts as a delivery, and RabbitMQ 4 otherwise deletes one that's been looked at 21 times. If a service on 1.x shares it, let that service create it: 1.x can't start if the queue has another type than the virtual host's default. If 2.0 has to be first, give its service another `deadLetterQueueName`.

### On RabbitMQ 3.13

RabbitMQ 3.13 reserves three file handles for each quorum queue. A service has 15 queues, so with a limit of 1,024, which is common in containers, about 20 services use them up. **The broker then hangs, and doesn't start again.** Raise the limit, as [RabbitMQ advises](https://www.rabbitmq.com/docs/production-checklist#resource-limits-file-handle-limit), such as with `docker run --ulimit nofile=65536`. RabbitMQ 4.x doesn't have this problem.

**If a quorum queue is deleted and declared again within about 50 ms, the service stops receiving for up to 30 seconds.** That's too fast to do by hand, but a script can. RabbitMQ then doesn't tell the service that its consumer is gone, so the transport consumes again whenever nothing has arrived for a while:

- It takes up to 30 seconds from when the service finishes the last message it was handling, so a slow handler makes it take longer. If messages were waiting, `RabbitMQ consumer replaced` is logged at the info level.
- Messages sent meanwhile stay in the new queue, if it's bound to their exchanges. The transport doesn't bind it, even with `withAutoProvision()`, so have the script do that, or run [`bus provision`](/guide/provisioning).
- An idle service opens a new channel and consumer about every 30 seconds, which shows in RabbitMQ's management UI and is normal.
- With `connectionRecovery` disabled, the service receives nothing until you restart it.

RabbitMQ 4.x nearly always tells the service, which then consumes again straight away. If it doesn't, the transport only notices once more messages are in the queue than the service handles at a time.

### Moving to a new queue

A service moves to quorum queues by getting a queue with a new name, and it keeps running meanwhile. In these steps, `orders` moves to `orders-v2`:

1. Run the current version without `withAutoProvision()`, and don't run its `bus provision` again. Either would bind the old queue again.
2. In the configuration of the new version, change `queueName` to `orders-v2` and remove `queueType`.
3. Run `bus provision` with it, and then straight away unbind `orders` from the exchanges of its messages, with the script below. **Provision first**, since a message that's published while neither queue is bound is dropped. One that's published while both are bound is handled twice, even with `withOutbox()`.
4. Deploy the new version next to the old one, and keep an old instance running until `orders` and its retry queues are empty.
5. Before you delete anything, check that nothing uses `orders` any more:
   - It's only bound to the default exchange and the one called `orders`.
   - No message that's stored to be sent later goes to it, in this service's store and in those of the services it sends requests to. On Postgres, with your persistence's schema: `select count(*) from workflows.outgoing_messages where destination = 'orders' or attributes->>'replyTo' = 'orders'`. In MongoDB's `outgoingmessages`: `{ $or: [{ destination: 'orders' }, { 'attributes.replyTo': 'orders' }] }`.
   - Every request it sent was answered. If you can't tell, keep the old queue and one old instance, which do no harm.
6. Stop the old version. Then delete `orders` and its retry queues, each only if it's empty and unused, and the `orders` and `orders-retry` exchanges.

To roll back before step 6, provision the old configuration again and unbind `orders-v2`. Deploy the old version, and keep a new instance until `orders-v2` is empty.

If the service still runs 1.x, skip step 1. 1.x binds its queue each time it starts, so don't deploy or scale it during the move, or else unbind `orders` again.

This unbinds a queue from the exchanges of its messages, over the [management API](https://www.rabbitmq.com/docs/management). The messages in it stay there:

<<< @/snippets/rabbitmq-unbind-queue.ts

## Message attributes

The message's [`messageId`](/guide/message-attributes/message-id) is sent as the AMQP `messageId` property, which is also the `TransportMessage.id`, since RabbitMQ doesn't assign ids of its own. AMQP limits it to 255 bytes, and longer ids are rejected when the message is sent. `sentAt` is sent in a `sentAt` header, because the AMQP `timestamp` property only has second precision. The correlation id is the `correlationId` property, the return address is the `replyTo` property, and `attributes` and `stickyAttributes` are JSON in headers of the same names. Retried and dead-lettered messages keep all of them.

## Replies

A [reply](/guide/workflows/request-reply) from `ctx.reply()` is sent through the default exchange with the requester's queue name as its routing key, so it goes straight to the requester's queue and no other queue receives it, even one bound to the reply's exchange. The queue is the request's return address, its `replyTo` property, which is the `queueName` of the bus that sent it. If that queue doesn't exist, the reply throws `EndpointNotFound`, and the default [recoverability policy](/guide/recoverability) moves the request to the dead letter queue.

Every message from a bus that receives messages has the AMQP `replyTo` property set. A consumer that isn't on @node-ts/bus and answers messages that have one, such as a listener that returns a value, sends its answer to the bus' queue, where it's dead-lettered unless the bus [has a handler for it](/guide/recoverability#messages-with-no-handler).

## Persistent messages

Messages are sent as persistent, and the queues are always durable, so messages survive a broker restart. For messages that are cheap to lose, set `persistentMessages: false`: the broker then doesn't have to write them to disk, and a restart loses those still in the queues. Messages that are retried or dead-lettered are always persistent.

The setting applies to each message as it's sent, so changing it needs no change to existing queues. Messages already in them stay as they were sent.

## Publisher confirms

A `send()`, `publish()` or `reply()` resolves once RabbitMQ confirms it has the message, which takes a round trip to the broker. When you send many messages from outside a handler, send them together with `Promise.all()` rather than awaiting one at a time. The bus already does that with the messages a handler sends.

If the connection is lost before the confirm, the transport sends the message again once it reconnects, with the same `messageId`. This never rejects a message, however often the connection is lost.

If RabbitMQ closes the channel or connection with an error, any message it hadn't confirmed may be the cause. The transport sends those again first, in small groups and then one at a time, to find the one RabbitMQ refuses. Other sends wait until it's found, which takes at most 32 round trips and a few reconnects. A message is rejected with the reason `refused` once RabbitMQ closes the channel for it alone, or closes the connection for it alone twice.

**A send waits for as long as it takes** while the broker can't be reached, or while it has a [memory or disk alarm](https://www.rabbitmq.com/docs/alarms) and stops reading from connections that publish. The transport logs a warning when an alarm starts. Code that can't wait, such as an API request, should use [`withOutbox()`](/guide/outbox) with `bus.transaction()`, which stores the message and sends it later, or stop waiting itself, knowing that the message may still arrive.

### When a message is refused

A send rejects with `RabbitMqMessageNotConfirmed` when RabbitMQ doesn't accept the message. Its `reason` is:

| `reason`    | Why                                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nacked`    | The broker refused to keep it, such as when a queue is full and has `x-overflow` set to `reject-publish`                                                                               |
| `refused`   | It can't be sent: it's too large, the user may not write to its exchange, or the channel or connection was closed each time it was sent                                                |
| `timed-out` | A message the bus has stored, with `withOutbox()`, `deliverAfter` or `deliverAt`, wasn't confirmed within 10 seconds. The bus sends it again later, so you only see this error in logs |
| `stopped`   | The bus was disposed before the message was confirmed                                                                                                                                  |

`mayArrive` says whether a queue may have the message anyway, or get it later. If it's `true`, sending the message again could deliver it twice, unless you give both the same `messageId` and the receiver uses the [inbox](/guide/outbox#the-inbox).

A message whose attributes or headers can't be sent is [refused](/guide/message-attributes#attributes-the-broker-refuses) before that, with `MessageNotSendable`, and nothing is sent or stored. That's one with:

- **Over 56 KB of headers**, which include its attributes, and the [sticky attributes](/guide/message-attributes#attributes-the-broker-refuses) of the message being handled. Put large data in the message itself.
- **A `correlationId`, `messageId`, `replyTo` or header name over 255 bytes.**
- **A [native header](/guide/middleware#transport-headers) that's `NaN`, infinite or under -2^63.**

Its content can be up to the broker's `max_message_size`, 16 MiB by default on RabbitMQ 4 and 128 MiB on 3.13. After refusing one, the transport rejects larger messages without sending them, so restart the service after raising the limit.

### When a quorum queue has no majority

RabbitMQ handles what's sent on a channel in order, and the first message a channel sends to a quorum queue has to wait for the queue's leader. If the queue has lost its majority, that message holds up every message sent after it, to any queue. RabbitMQ rejects it after about a minute, with the reason `nacked`, and the next message to that queue holds up the rest again.

A channel that has already sent to the queue isn't held up, so this usually starts when the transport reconnects during the outage. It ends when the queue has a majority again. The transport can't avoid it, because its messages share a channel.

### Duplicates and losses

A message can be delivered more than once:

- A send that resolves can deliver an extra copy each time the connection is lost during it, since RabbitMQ may already have had the message.
- A stored message that isn't confirmed in time is sent again when its lease ends, 30 seconds later or more. If RabbitMQ had the first copy, the queue gets a second.
- A message is retried or dead-lettered by copying it to another queue, and it's only removed from the service queue once RabbitMQ confirms the copy. If the connection is lost in between, the original is handled again as well.

Each copy has the same `messageId`, so a receiver that uses `withOutbox()` skips the second. Otherwise, make [handlers idempotent](/guide/message-attributes/message-id).

A message can be lost:

- When it's in a queue that's deleted, or RabbitMQ routes it to a service queue that's [missing](#when-the-service-queue-is-missing). With classic queues, that includes a retry that falls due.
- With [classic queues](#queue-types), when the service queue is full and has `x-overflow` set to `reject-publish`, and a message in a retry queue falls due. RabbitMQ drops it without telling the transport, whether it's a retry or a [dead letter that waits](#when-a-message-can-t-be-retried-or-dead-lettered), so don't set that on a service queue.
- Without `withOutbox()`, when the process is killed before a message is confirmed.
- With classic queues, when the broker crashes or restarts soon after a retry falls due, even with `withOutbox()`. See [below](#retries-and-broker-crashes).

#### Retries and broker crashes

When a retry's delay ends, RabbitMQ moves it from its retry queue to the service queue.

With quorum queues, it keeps the retry until the service queue has it, so a crash or restart loses none, but some can [arrive 3 minutes late](#late-retries-after-a-broker-restart).

With classic queues, RabbitMQ can remove the retry from the first queue before the second is written to disk, and it doesn't tell the transport. If the broker is killed or its machine fails in between, **the retry is lost**, whether it was waiting in the service queue or already being handled. Restarting the broker cleanly can lose retries too.

RabbitMQ writes the service queue to disk when it confirms a message that was sent to it, so the gap is usually well under a second on a queue that keeps getting new messages. On one that gets little but retries, it can be several seconds. A dead letter that [waits for its queue](#when-a-message-can-t-be-retried-or-dead-lettered) is moved the same way, so it can be lost too.

A retry whose delay hasn't ended is safe, and so is a message that hasn't been retried.

#### Late retries after a broker restart

**With quorum queues, some retries can arrive about 3 minutes late after the broker restarts, unless you change a broker setting.** If the service queue isn't ready yet when a retry falls due, RabbitMQ only tries again after that long. None is lost.

It's more common the more busy queues a broker has. With 10 busy services, it happened in 13 of 30 clean restarts in one run on 4.3 and 2 of 20 in another, and in 3 of 30 on 3.13. With one service, it never did. In a cluster of three nodes, it didn't happen when one node failed, since the queues carry on on the others.

To have RabbitMQ try again after 5 seconds, set this in the broker's `advanced.config`, on every node:

```erlang
[{rabbit, [{dead_letter_worker_publisher_confirm_timeout, 5000}]}].
```

Or set it with an environment variable, such as in a container:

```sh
RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS="-rabbit dead_letter_worker_publisher_confirm_timeout 5000"
```

It can't be set in `rabbitmq.conf`: the broker doesn't know it there, and doesn't start. It takes effect when the broker starts, for every quorum queue on it that dead-letters at least once, including those of other applications. If one of those dead-letters to a classic queue that takes over 5 seconds to confirm a message, that message can arrive twice. The transport's own queues aren't affected.

If you can't change your broker's settings, as with some hosted brokers, the transport can't avoid the delay.

### Stopping while messages are being sent

After the bus starts to stop, handlers can still send, and `dispose()` waits until RabbitMQ confirms what they sent. During an outage or an alarm that can take as long as the outage or alarm does, since nothing else would send those messages. A warning is logged after 5 seconds and then every minute, with how many there are. If the process is killed first, they can be lost.

[`withShutdownTimeout()`](/getting-started/shutting-down#giving-it-a-deadline) limits how long `dispose()` waits for that. What RabbitMQ hasn't confirmed by then may be lost.

With `withOutbox()`, `dispose()` doesn't wait for that. The messages are stored, so after 5 seconds they're left for another instance to send. `connectionRecovery.maxRetries` also ends the wait in an outage, but loses the messages.

A message that's being retried or dead-lettered stops waiting after 5 seconds too, and is delivered again if RabbitMQ never confirms its copy. If its queue was deleted, nothing would deliver it again, so `dispose()` waits for the copy for as long as [it waits for the broker](/getting-started/shutting-down#what-dispose-waits-for). If that ends first, or the transport gives up after `connectionRecovery.maxRetries`, the message may be lost, and an error with its id is logged. A send from outside a handler that isn't confirmed within 5 seconds of the bus disconnecting rejects with the reason `stopped`, unless an alarm is holding it up.

### Stopping while the service queue is missing

A bus that uses `withAutoProvision()` and stops while its service queue is missing, or RabbitMQ refuses its topology, waits 5 seconds for that to be fixed. Then:

- **Sends that wait for the queue** reject with `RabbitMqTopologyRefused`, since they were never sent. A handler that awaits one fails, and its message is kept like any other that failed.
- **Messages waiting to be retried** go to the dead letter queue, since their own queue may be gone. Their failure is `RabbitMqTopologyRefused`, which says why they weren't retried. The error their handler failed with is only in the logs. Once the service queue is back, move them to it.
- **If the dead letter queue refuses them too**, they wait in a retry queue for 7 days, and then go to the dead letter queue through the service queue, which has to be back by then.

`dispose()` can take 5 seconds longer for this. If the queue's node was only down, the queue still has the messages that were being handled when the node comes back, so they're handled again as well as dead-lettered.

## Messages that never finish

A message that crashes the process each time is [dead-lettered](/guide/recoverability#messages-that-never-finish) after 10 deliveries that ended without it being settled. RabbitMQ counts those itself for quorum queues. It doesn't for classic ones, so the transport replaces a redelivered message with a copy that has the count in an `abandonedDeliveries` header.

The transport's quorum queues also have a `x-delivery-limit` of 1,000, in case the bus' limit is turned off. RabbitMQ moves a message that reaches it to the dead letter queue, without failure metadata.

RabbitMQ gives a handler 30 minutes, its [`consumer_timeout`](https://www.rabbitmq.com/docs/consumers#acknowledgement-timeout). It then delivers the message again, which counts as a delivery that didn't finish. Raise the timeout if your handlers can take longer.

## Replaying dead letters

[`bus failed --source dead-letters`](/guide/dead-letters) lists a service's dead letters, with why each failed, and replays or removes them, also when services share the queue. Before RabbitMQ 4.3 it needs `managementUrl`: see [what differs on RabbitMQ](/guide/dead-letters#rabbitmq).

If each service has a dead letter queue of [its own](#configuration), a [shovel](/guide/dead-letters#rabbitmq-shovel) moves everything in it back to the service queue. It can't filter, so on a shared queue it sends the messages of every service to one of them.

A replayed message keeps its attributes, `messageId` included, and gets all its attempts again. After a shovel, it still has the `bus-failure` header of the last time on its first attempt. If it's dead-lettered again, that's replaced with the new failure.

## When the queue is missing or refused

The bus keeps running while its queue is gone, or while RabbitMQ refuses it, and carries on once the queue is back.

### When the service queue is missing

If the service queue is deleted, or RabbitMQ refuses the consumer, the process keeps running and the transport keeps trying to consume, so you can delete and recreate a queue without restarting the service:

- **Receiving** stops, and an error that names the queue is logged, then at most once a minute while it lasts. The attempts back off to `connectionRecovery.maxDelay`, 30 seconds by default, start again when the connection comes back, and never end: `maxRetries` only limits attempts to reconnect. Once the bus receives again, `RabbitMQ consumer restored` is logged. Alert on the error, since nothing else shows that the bus isn't receiving.
- **Sending** still works, even if the connection is lost and comes back. With `withAutoProvision()`, messages this service handles are [held back or rejected](#sending-while-the-topology-is-refused) instead of lost.
- **Messages being handled** when the queue was deleted can still be retried or dead-lettered, even if the connection is lost too. If the bus stops, those it had received but not started handling are put back on the queue if it's there again, or else go to the dead letter queue. If the queue is deleted in the last few milliseconds before the bus stops, RabbitMQ hasn't told the transport yet, and those messages are lost without a log.
- **Messages in the queue** when it's deleted are lost, as are those routed to it while it's missing. A retry that falls due meanwhile is lost with classic queues. With quorum queues it waits, and arrives up to 3 minutes after the queue is back.
- **Retries made while the queue is missing** wait in the process until it's back, and then go to a retry queue. `bus provision` declares the queue a moment before it binds it, and RabbitMQ would lose a retry that falls due in between. So one that's due within 10 seconds of the queue's return only falls due after them. A retry with a short delay can arrive up to 10 seconds late then, or 16 if one with a longer delay is ahead of it in its [retry queue](#topology).
- **A bus that starts between the two**, once the queue is declared but before it's bound, doesn't know that the queue was missing. It can still lose a retry with a short delay, or with quorum queues get it 3 minutes late, so let `bus provision` finish before you start one.

Recreate the queue with [`bus provision`](/guide/provisioning), which also binds it to the exchanges of the messages it handles. A queue that's only declared, without its bindings, receives nothing that's sent or published.

With `withAutoProvision()`, the transport declares the queue again itself. If RabbitMQ refuses that, such as when the queue was recreated with other arguments, the bus receives nothing until the queue is deleted or matches.

Starting a bus while its queue is missing, after it was initialized, waits for the queue in the same way. With recovery disabled, a bus whose consumer is cancelled receives nothing more until it's restarted, and `start()` throws `ResourcesNotProvisioned` if the queue is missing, unless the bus uses `withAutoProvision()`.

### Sending while the topology is refused

RabbitMQ confirms a message even when no queue is bound to its exchange, and then drops it. So a bus that uses `withAutoProvision()` doesn't send a message that it handles itself until RabbitMQ has accepted its queues and bindings again. What happens to the send depends on why RabbitMQ refuses them:

| RabbitMQ's reply                                                                     | A send or publish of a message this service handles                                                       |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `404`, such as while the node that has the queue is down                             | Waits until the queue is back, or the bus stops. An error is logged at most once a minute                 |
| `403`, `405` or `406`: no permission, an exclusive queue, or one with other settings | Rejects with `RabbitMqTopologyRefused`, whose message names the queue and whose `help` says how to fix it |

- Messages that only other services handle are still sent, as are replies to other queues. An event with no subscribers still resolves.
- A stored message, with `withOutbox()`, `deliverAfter` or `deliverAt`, that isn't sent within 10 seconds is sent again later, as always.
- A message being handled that's retried waits until the topology is accepted, since the retry comes back through the service queue. Dead letters don't wait.
- The transport keeps trying, so sends work again within `connectionRecovery.maxDelay` of the fix, without a restart.
- If the bus stops first, [nothing waits for the topology for longer than 5 seconds](#stopping-while-the-service-queue-is-missing).

On RabbitMQ 3.13, if the node that has the queue is killed while the transport stays connected to another, a send rejects with `RabbitMqMessageNotConfirmed` and the reason `nacked` instead of waiting.

A message sent in the moment between the queue being deleted and RabbitMQ telling the transport can still be lost. Without `withAutoProvision()`, the transport can't tell whether the queue is bound, so messages this service handles are sent, and lost while the queue is missing. RabbitMQ only tells a transport that's consuming, so while it isn't, such as when another client's exclusive consumer blocks it, a deleted queue isn't noticed and messages sent to it are lost.

## When a message can't be retried or dead-lettered

If RabbitMQ refuses the copy of a message, such as when a queue was deleted or is full, the message goes to another queue, so that it isn't lost and doesn't hold up the messages behind it:

| Refused by            | Then it goes to                                                    | And if that refuses it too                        |
| --------------------- | ------------------------------------------------------------------ | ------------------------------------------------- |
| The dead letter queue | A retry queue for 30 seconds, then the dead letter queue again     | After 5 seconds, the back of the service queue    |
| A retry queue         | After 5 seconds, the back of the service queue, counted as a retry | The front of the service queue, to be redelivered |

**A dead letter that waits isn't handled again.** The recoverability policy has already given up on it, so the transport only tries the dead letter queue again, every 30 seconds until the queue accepts it, however long that takes. It arrives with the failure it was first dead-lettered with. While it waits, a `deadLetterPending` header marks it.

An error is logged when a message is first refused, with its id, the queue and RabbitMQ's reason, and then at most once a minute while messages are still refused. With `withAutoProvision()`, a missing dead letter queue is declared again straight away instead.

A message that waits comes back through the service queue. With classic queues, if that's full by then and has `x-overflow` set to `reject-publish`, RabbitMQ drops the message.

While you upgrade a service from an earlier version, instances that still run it don't know the `deadLetterPending` header, and handle such a message again.

Copies leave out the `userId` and `expiration` properties of the original. RabbitMQ refuses a message with another user's `userId`, and an `expiration` would remove the message from the dead letter queue.

### Large headers

A retried or dead-lettered message gets a few more headers, such as its failure. The limit on what's sent leaves room for them, but a message from another client, or from an earlier version, can have too many. A dead letter then leaves out, until the rest fits:

1. the broker's `x-death` headers
2. the stack trace of the error, and all but the start of its name and message
3. the sender's own headers, the largest first

The `droppedHeaders` header of the dead letter lists the names of the headers that were left out, and a warning is logged with them. The message, its attributes and its failure are always kept. A message that can't be retried because of its headers is dead-lettered instead, with the error of its handler. If its attributes alone leave no room for the failure, it waits in a retry queue and its handler runs again every 30 seconds, with an error logged each time.

Another client can also send a header that can't be sent again, such as `NaN`, or tables nested more than 100 levels deep. Retries and dead letters leave it out, and name it in `droppedHeaders`. A property such as `messageId`, or the name of a header, can also be too long to send again if it isn't valid UTF-8. Copies leave that out too, and a warning names the property.

## See also

- [Provisioning](/guide/provisioning)
- [Retries and dead letters](/guide/recoverability)
- [`RabbitMqTransportConfiguration`](/api/bus-rabbitmq/interfaces/RabbitMqTransportConfiguration) in the API reference
