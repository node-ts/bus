---
title: NATS
titleTemplate: ':title JetStream in TypeScript | @node-ts/bus'
description: Run @node-ts/bus on NATS JetStream, with durable consumers, delayed retries and dead letters, using NatsTransport from @node-ts/bus-nats.
---

# NATS

`NatsTransport` from `@node-ts/bus-nats` sends and receives messages through [NATS JetStream](https://docs.nats.io/nats-concepts/jetstream), which stores them in streams until each service has handled them. This page covers when to use it, configuring and provisioning it, how messages are received and retried, and keeping them safe.

<PackageBadge pkg="bus-nats" />

## When to use it

Use it when you already run NATS, or want a small broker that also runs as a cluster. You can move to another transport later without changing your messages, handlers or workflows.

It needs **NATS 2.12.4 or later, with JetStream turned on**. JetStream is off by default: start the server with `-js`, or with a `jetstream` block in its configuration. An older server throws `NatsServerTooOld` when the bus connects.

Read [Keeping messages safe](#keeping-messages-safe) before you use it in production.

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-nats @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-nats @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-nats @node-ts/bus-core
```

:::

Configure a `NatsTransport` and pass it to the bus configuration:

<<< @/snippets/nats.ts

## Configuration

| Option       | Default                | Description                                                                                                                                                                                                                                                                                          |
| ------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`  |                        | The queue this service receives from. Every instance of the service has the same one.                                                                                                                                                                                                                |
| `connection` | `{}` (localhost)       | The [`connect()` options](https://github.com/nats-io/nats.js/blob/main/core/README.md#connection-options) of `@nats-io/transport-node`, such as `servers`, `user`, `pass`, `token`, `authenticator` and `tls`. A user and password in the address of a server are ignored, so use `user` and `pass`. |
| `prefix`     | `bus`                  | What every stream and subject starts with. Services that send each other messages need the same one. Give each environment that shares a NATS account its own.                                                                                                                                       |
| `ackWaitMs`  | `30000`                | How long a received message is held for, in milliseconds, before it's delivered again. The bus renews it while the message is handled, so it's how long a message waits after its process stopped. Changing it takes effect once you provision the queue.                                            |
| `replicas`   | `3`, or `1` on its own | How many servers of a cluster keep each stream that provisioning creates: `1`, `3` or `5`. It doesn't change streams that exist.                                                                                                                                                                     |

To connect to a cluster with a credentials file, which holds a JWT and an NKey:

<<< @/snippets/nats-credentials.ts

With an NKey alone, use `nkeyAuthenticator()`. Install `@nats-io/transport-node` in your application to import these.

The transport makes one connection, and opens it again whenever it's lost. It sends the server a ping every 5 seconds, so it notices one that stopped answering within about 15 seconds. Set `pingInterval`, `maxPingOut`, `reconnectTimeWait` or `maxReconnectAttempts` in `connection` to change that.

## Sending and receiving

A sent command or published event goes to the subject `bus.message.<$name>`, in the stream `bus-messages`. Each service has a durable consumer in that stream, named after its queue, that receives the messages it handles. Every instance of the service reads the same consumer, so each message goes to one of them. NATS removes a message once every service that receives it has handled it.

::: warning Provision receivers before senders
NATS drops a message that no service has been provisioned to receive, and doesn't say so: `send()` and `publish()` resolve, and nothing is logged. So [provision](#provisioning) a service that handles a message before another one sends it.
:::

A service that handles an event for the first time can also get earlier ones: those that NATS still keeps for another service.

A service also has a stream of its own, `bus-queue~<queue>`, for replies, retries and replayed dead letters.

`send()` and `publish()` resolve once NATS has stored the message. Until then the transport sends it again, with an id by which NATS recognises a second copy for two minutes.

Each instance only asks for as many messages as it has free workers. It asks both of its streams, so now and then more arrive than it can handle. It holds those until a worker is free, and puts them back after `ackWaitMs`, for another instance.

A message that isn't settled within `ackWaitMs`, such as when the process stops, is delivered again. While it's handled, the bus [renews that time](/guide/long-running-processes#how-long-a-handler-can-take), for up to 5 minutes. A handler that takes longer has its message handled a second time while it's still running. If the first run then fails, it changes nothing: the message isn't retried or dead-lettered twice. The same goes for a service that's cut off from NATS, or blocks its event loop, for longer than `ackWaitMs`. Make handlers [idempotent](/guide/idempotent-handlers), or use [`withOutbox()`](/guide/outbox), whose inbox skips a copy of a message that was already handled. There's no strict ordering between messages.

On a cluster, a service that stops gracefully can still leave a few messages that were on their way to it. Nothing is lost: each is delivered again once its `ackWaitMs` ends.

### Messages from other systems

A system that isn't on @node-ts/bus can publish a message to its subject. The `bus-attributes` header is optional, and holds its [attributes](/guide/message-attributes):

```sh
nats pub --jetstream 'bus.message.billing/order-paid' \
  '{"$name":"billing/order-paid","$version":0,"orderId":"o-1"}' \
  -H 'bus-attributes:{"messageId":"a-unique-id","attributes":{},"stickyAttributes":{}}'
```

To receive from a stream of another system, use a [custom handler](/guide/messages/system-messages) with a subject of that stream as its `topicIdentifier`. The stream has to exist. Provisioning adds a consumer to it, named `bus~<queue>`, which receives messages published from then on.

## Retries and dead letters

When the [recoverability policy](/guide/recoverability) retries a message, the transport stores a copy that NATS [sends to the queue once it's due](https://github.com/nats-io/nats-architecture-and-design/blob/main/adr/ADR-51.md), and then acknowledges the message. So the delay outlives the process, and no other service gets the message again. The copy is due at a time that the service works out, so if its clock is wrong, the delay is off by as much.

Deliveries that weren't settled in time aren't failed attempts. They're counted apart, and after 10 in a row the message is [dead-lettered](/guide/recoverability#messages-that-never-finish).

A dead-lettered message goes to the stream `bus-dead-letters`, on the subject `bus.dead-letter.<queue>`, with its [failure metadata](/guide/recoverability#failure-metadata) in a `bus-failure` header. A message that can't be parsed goes there straight away. If its headers can't be read either, such as one with a space in a name, its dead letter doesn't have them. **NATS keeps them until you remove them.** To list, replay or remove them, use [`bus failed --source dead-letters`](/guide/dead-letters#nats).

## Delayed delivery

Messages sent with [`deliverAfter` or `deliverAt`](/guide/delayed-delivery) are stored by the persistence until they're due, as on any transport, so use a persistence that stores them, such as [Postgres](/persistence/postgres) or [MongoDB](/persistence/mongodb).

## Keeping messages safe

**A power cut can lose messages that NATS has confirmed.** NATS confirms a message once it's written to a file, but by default it only makes the operating system [write that to the disk every 2 minutes](https://docs.nats.io/nats-concepts/jetstream). If NATS alone crashes or restarts, nothing is lost. If the machine loses power or its operating system crashes, what was sent since then can be. To reduce that:

- **Run a cluster of three servers, on machines that don't fail together**, such as in different zones. NATS then confirms a message once most of them have it. Provisioning asks for three replicas by default. The latest messages can still be lost if several of the machines lose power at the same time.
- **Set [`sync_interval: always`](https://docs.nats.io/reference/config/jetstream/sync_interval)** in the server's `jetstream` block. It then writes each message to the disk before it confirms it. That's the safest, and slows down everything on the server. A server on its own needs it to keep every message through a power cut.

**Retired services keep messages forever.** A consumer that nothing reads still holds on to every message it's meant to receive, so `bus-messages` grows. [Delete what a service leaves behind](/guide/pruning#removing-a-queue) when you retire it.

**Don't set limits on the streams**, such as `max_age` or `max_bytes`, unless you'd rather lose messages than run out of disk. The bus sets none. A stream with `consumer_limits.inactive_threshold` is refused with `NatsStreamLimitsInactiveThreshold` by `provision()` and `initialize()`, since NATS would delete the consumer of a service that's down for that long, with its unread messages. Remove the limit.

## Streams and subjects

| Stream              | Subjects                                      | Holds                                                          |
| ------------------- | --------------------------------------------- | -------------------------------------------------------------- |
| `bus-messages`      | `bus.message.<$name>`                         | Sent and published messages, until each service handles them   |
| `bus-queue~<queue>` | `bus.queue.<queue>` and `bus.retry.<queue>.*` | Replies, retries and replayed dead letters of one service      |
| `bus-dead-letters`  | `bus.dead-letter.<queue>`                     | Dead letters of every service, until you replay or remove them |

`bus` is the `prefix`. Characters that NATS reserves are written as `=` and their hexadecimal code: a queue called `@hotel/reservations` has the stream `bus-queue~@hotel=2Freservations`. So is a `~`, which separates the prefix from the queue, so that no two services get the same names. In a message's `$name`, `/` and `~` stay as they are.

## Provisioning

The transport creates nothing when the service starts. Create its streams and consumers at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. It provisions:

| Type                | Resource                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nats-stream`       | The [three streams](#streams-and-subjects) above. A send-only bus only provisions `bus-messages`                                                                         |
| `nats-subscription` | A subject that a consumer of the service receives: its queue, each message it handles, and each `topicIdentifier` of a [custom handler](/guide/messages/system-messages) |

It adds what's missing and never removes anything, so the version that's running keeps receiving. It never changes a stream that exists, and throws `NatsStreamNotUsable` if one has settings that would lose messages. It does set `max_deliver`, `max_ack_pending`, `headers_only` and `inactive_threshold` of the service's consumers back to what the bus needs. If a consumer has a setting that NATS can't change, such as its `ack_policy`, it throws `NatsConsumerNotUsable`. On a cluster with too few servers for `replicas`, it throws `NatsReplicasNotAvailable`.

At `initialize()`, the transport checks with read-only calls that all of this exists, with those settings, and throws `ResourcesNotProvisioned` naming what doesn't. `withResourceVerification(false)` turns that off.

If a consumer is deleted or paused while the service runs, [`bus.health()`](/guide/health-checks) reports the transport as `down`. Provision the service again, or resume the consumer, and it carries on without a restart.

### Permissions

`bus provision --dry-run --permissions` prints what the service needs at runtime, as a `nats-permissions` document. It has the form of the [`permissions`](https://docs.nats.io/running-a-nats-service/configuration/securing_nats/authorization) of a user in the server's configuration. For a service whose queue is `reservations-service`:

```json
{
  "publish": {
    "allow": [
      "bus.message.reservations/reserve-room",
      "bus.queue.*",
      "bus.retry.reservations-service.*",
      "bus.dead-letter.reservations-service",
      "$JS.API.STREAM.NAMES",
      "$JS.API.CONSUMER.INFO.bus-queue~reservations-service.reservations-service",
      "$JS.API.CONSUMER.MSG.NEXT.bus-queue~reservations-service.reservations-service",
      "$JS.ACK.bus-queue~reservations-service.reservations-service.>",
      "$JS.ACK.*.*.bus-queue~reservations-service.reservations-service.>",
      "$JS.API.CONSUMER.INFO.bus-messages.reservations-service",
      "$JS.API.CONSUMER.MSG.NEXT.bus-messages.reservations-service",
      "$JS.ACK.bus-messages.reservations-service.>",
      "$JS.ACK.*.*.bus-messages.reservations-service.>"
    ]
  },
  "subscribe": { "allow": ["_INBOX.bus.reservations-service.>"] }
}
```

It can publish the messages that the bus handles or [lists with `withSentMessages()`](/guide/provisioning#what-gets-provisioned), and reply to any queue. It can only read its own.

Provisioning, pruning and [dead letters](/guide/dead-letters#permissions) need more, so run them as another user. Besides those above, it needs to publish to:

- **`bus provision`**: `$JS.API.STREAM.CREATE.*`, `$JS.API.STREAM.INFO.*`, `$JS.API.CONSUMER.INFO.*.*` and `$JS.API.CONSUMER.DURABLE.CREATE.*.*`.
- **`bus prune`**: the same without the first, and `$JS.API.STREAM.MSG.GET.*` and `$JS.API.CONSUMER.DELETE.*.*`.

## Pruning

[`bus prune`](/guide/pruning) finds the messages that the service's consumers receive and it no longer handles, and stops them with `--apply`.

On NATS, that also deletes those of them that are waiting, since they're kept in the stream until the service has received them. So **it leaves a subscription that still has unread messages**, says up to how many, and exits with `1`:

```txt
Up to 2 messages of bus.message.reservations/cancel-room are still waiting for this service, and removing the subscription would delete them. It was left as it is.
```

**Prune once nothing sends those messages to this service any more.** It counts them again just before it removes the subscription, but one that arrives in that instant is lost.

Normally you only have to wait. The new version receives them, and [dead-letters](/guide/recoverability#leftover-subscriptions) those it has no handler for. Then prune again.

To delete them unread, use the [`nats` CLI](https://github.com/nats-io/natscli) command that the error gives. It sets which subjects the consumer keeps, and asks you to confirm:

```sh
nats consumer edit bus-messages reservations-service \
  --filter 'bus.message.reservations/reserve-room'
```

NATS counts all the messages that a consumer hasn't settled together, so the number can include some of its other messages.

## Replies

A [reply](/guide/workflows/request-reply) from `ctx.reply()` goes straight to the queue of the service that sent the request, which is its `queueName`. A reply to a queue that doesn't exist throws `EndpointNotFound`. While NATS doesn't confirm a reply, the transport tries again for up to 30 seconds, and then throws `NatsSendTimedOut`.

## Message attributes

Each message has its body as JSON, a `bus-attributes` header with its [attributes](/guide/message-attributes), and the headers that [outgoing middleware](/guide/middleware#transport-headers) sets. The names `bus-attributes`, `bus-failed-attempts`, `bus-abandoned-deliveries` and `bus-failure`, and those starting with `Nats-`, are reserved. NATS removes spaces from the start and end of a header's value.

The attributes and headers of a message can take 56 KB together, and with its body, 8 KB less than the server's `max_payload`, which is 1 MB by default. The transport checks that before it sends the message, and throws [`MessageNotSendable`](/guide/message-attributes#attributes-the-broker-refuses). The rest is for what a retry or dead letter adds.

## Running NATS locally

```sh
docker run -d -p 4222:4222 nats:2.15.4-alpine -js
```

## See also

- [Provisioning](/guide/provisioning)
- [Retries and dead letters](/guide/recoverability)
- [`NatsTransportConfiguration`](/api/bus-nats/interfaces/NatsTransportConfiguration) in the API reference
