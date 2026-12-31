---
title: Google Cloud Pub/Sub
titleTemplate: ':title transport | @node-ts/bus'
description: Send events and commands between TypeScript services on Google Cloud Pub/Sub, with retries and dead letters, using @node-ts/bus-google-pubsub.
---

# Google Cloud Pub/Sub

[Pub/Sub](https://cloud.google.com/pubsub/docs/overview) is Google Cloud's managed message broker. `@node-ts/bus-google-pubsub` sends each message to a topic of its own, and each service has a subscription to the topic of every message it handles. Failed messages are retried after the delay your [recoverability policy](/guide/recoverability) chooses, however long that is, and `bus provision` creates the topics and subscriptions at deploy time. This page covers installing, configuring and provisioning it.

<PackageBadge pkg="bus-google-pubsub" />

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-google-pubsub @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-google-pubsub @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-google-pubsub @node-ts/bus-core
```

:::

Google's client depends on `protobufjs`, whose install script only prints a warning. If your package manager asks whether it may run, such as pnpm with `allowBuilds`, you can refuse it.

Configure a `GooglePubSubTransport` and pass it to the bus configuration:

<<< @/snippets/google-pubsub.ts

## Credentials

The transport uses Google's [application default credentials](https://cloud.google.com/docs/authentication/application-default-credentials):

- **On Google Cloud**, attach a service account to what runs the service.
- **On your computer**, run `gcloud auth application-default login`, or use [the emulator](#running-it-locally).
- **Anywhere else**, set `GOOGLE_APPLICATION_CREDENTIALS` to a credentials file.

For other credentials, pass your own `PubSub` client. The transport makes connections with its settings, and doesn't close it:

<<< @/snippets/google-pubsub-client.ts

Without credentials `initialize()` rejects with `GooglePubSubCredentialsMissing`, and without a project with `GooglePubSubProjectMissing`.

## Configuration

| Option                    | Default       | Description                                                                                                                                                                                                                                           |
| ------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`               |               | The name of the service. Its queue, and its subscription to each message, are named after it.                                                                                                                                                         |
| `deadLetterQueueName`     | `dead-letter` | Where messages go once they're out of attempts. Every service shares the default, so give each its own.                                                                                                                                               |
| `projectId`               |               | The project of the topics and subscriptions. The default is that of the `PubSub` client you pass, then `PUBSUB_PROJECT_ID`, `GOOGLE_CLOUD_PROJECT`, and that of the credentials.                                                                      |
| `ackDeadlineSeconds`      | `30`          | How long Pub/Sub holds a message before it delivers it again, from 10 to 600. The bus [renews it](/guide/long-running-processes#how-long-a-handler-can-take) while a handler runs, so it mostly sets how soon a message is tried again after a crash. |
| `messageRetentionSeconds` | `604800`      | How long Pub/Sub keeps a message that isn't handled, from 600 to 2,678,400 (31 days). It's then lost.                                                                                                                                                 |
| `resolveTopicName`        |               | Maps a message name to its topic. By default `@acme/orders/order-placed` is sent to `acme.orders.order-placed`. See [Names](#names).                                                                                                                  |

## Topology

For a service with the `queueName` `billing`, the transport uses:

- a topic for each message, named by `resolveTopicName`. `send()` and `publish()` both send to it.
- `billing.from.<topic>`, a subscription to the topic of each message the service handles, and to each `topicIdentifier` of a [custom handler](/guide/messages/system-messages). That can be the name of a topic, or its path in another project, such as `projects/other/topics/uploads`. Anything else throws `GooglePubSubTopicIdentifierInvalid`.
- `billing.queue`, a topic with one subscription. Only [replies](#replies), retries and replayed dead letters go there.
- `<deadLetterQueueName>.dlq`, a topic with one subscription, which keeps dead letters for 31 days.

A message that no service subscribes to is dropped by its topic. Messages are delivered in any order: the transport sets no ordering key.

### Names

Two names never share a topic or a queue by accident:

- **A message** named like a package, `@acme/orders/order-placed`, has its `/` replaced with `.`. A name of only letters, digits, `_` and `-` stays as it is. In any other, what's left out or replaced with `-` is made up for by a hash at the end.
- **A queue** with only letters, digits, `_` and `-` in its name, that starts with a letter and has at least 3 characters, keeps it. Any other name gets a hash, so `orders.eu` and `orders-eu` are two queues.
- **A name that's too long** is shortened, and gets a hash too.

If your `resolveTopicName` gives several messages the same topic, a service that handles one of them receives them all. The transport logs a warning that lists them.

## Throughput

Google takes about a second to answer a request for messages, and 50 ms to confirm that one is settled. So once a message has a backlog, the transport **reads ahead** with several requests at a time: about as many messages as the workers handle in 2 seconds, up to 1,500, or 32 MB. It takes them from the subscriptions in turn, so a message with a backlog doesn't keep the others waiting.

The 32 MB leave out the next message of each subscription, which is always read. A service with a backlog of 9 MB messages in 50 subscriptions can hold 450 MB of them, and use over 1 GB of memory, even with a concurrency of 1.

This is what one subscription gave with a backlog, a handler that takes 5 ms, and a client about 50 ms from Google:

| Instances | Concurrency | Average of the first 15 seconds |
| --------- | ----------- | ------------------------------- |
| 1         | 1           | 110 to 120 a second             |
| 1         | 10          | 370 to 510 a second             |
| 1         | 50          | 410 to 790 a second             |
| 3         | 10          | 860 a second                    |

Google's own speed varies that much from one run to the next. Once it was going, an instance with a concurrency of 10 handled about 600 a second.

The first requests on a new subscription take Google 3 to 4 seconds, which is part of that average. A single message in an empty queue is handled about 60 ms after it's sent, and sometimes 700 ms.

What an instance has read ahead, others can't have. It puts a message back once that has waited 10 seconds for a worker, so an instance that hangs doesn't keep them.

**Workers don't wait for Google to confirm that a message is gone.** When a process is killed, up to 50 messages that it had just handled are handled again, and one more for each it can handle at a time, so make handlers [idempotent](/guide/outbox).

Once 50 confirmations are missing, the workers do wait. So with handlers that take a few milliseconds and 50 ms to Google, an instance handles about 850 messages a second at most with a concurrency of 10, and 1,500 with 50. It's more from within Google Cloud, which is closer. To handle more, run more instances.

## Retries and dead-lettering

To retry a message, the transport publishes a copy to `billing.queue`, with one more failed attempt, and then acknowledges the original. If the process stops between the two, the message is handled twice rather than lost. That can happen to up to 200 messages that failed just before it was killed, and one more for each it can handle at a time.

**An original is only acknowledged once its copy is safe.** Pub/Sub accepts a message for a topic without subscriptions and drops it, so the transport looks at the queue's subscription before and after it publishes a copy. If the subscription is missing, the original stays where it is, `ResourcesNotProvisioned` names the subscription in the logs, and [`bus.health()`](/guide/health-checks) is `down` until `bus provision` has created it again. The same goes for the dead letter queue. Google can take over a minute to deliver from a subscription that was deleted and created again. Retries published meanwhile arrive once it does.

Pub/Sub can't publish a message for later. The copy says when it's due, and the service that receives it has Pub/Sub hide it until then. Pub/Sub does that for 10 minutes at the most, so a longer delay takes several copies. A delay can be up to 366 days.

Each instance goes by its own clock. If one is a minute fast, the retries it handles are a minute early.

When the policy dead-letters a message, the transport publishes it to the dead letter queue with its attributes and its [failure metadata](/guide/recoverability#failure-metadata). [`bus failed`](/guide/dead-letters#bus-failed) lists, replays and removes them.

**Pub/Sub never says that a queue is empty.** `bus failed list` therefore always says that its list may be incomplete, and exits with 1. Look again if you miss one. Replaying or removing by id exits with 0 once it has found every id. It holds the dead letters it looks at, so a second person sees none of them until the first has finished, or a minute after their process was killed. Replaying takes a few seconds for each message.

### Handlers that outlast their lease

When a handler takes longer than [`withMaxLeaseRenewal()`](/guide/long-running-processes#how-long-a-handler-can-take) allows, Pub/Sub delivers its message again. If the first handler then fails, its message isn't copied, or there would be two. The transport throws `GooglePubSubLeaseEnded`, and the other delivery counts as abandoned.

### Messages that crash the process {#messages-that-crash}

Pub/Sub counts how often it delivers a message, and the bus dead-letters one that [never finishes](/guide/recoverability#messages-that-never-finish). Google calls that count approximate, so it can take a delivery more or less.

As a backstop, each subscription has Pub/Sub itself move a message to the dead letter queue after 100 deliveries, the most it allows. That's without failure metadata, and only if Google's own account has [its two roles](#runtime-permissions). Keep the limit of `withAbandonedMessageLimit()` well below 100.

Messages that were read ahead are abandoned with the one that stops the process. Once a message was abandoned, the transport stops reading ahead for a while, and puts others back before it hands out one that was abandoned twice. Even so, one that keeps being handled beside it can be dead-lettered too if `withAbandonedMessageLimit()` is 2 or 3. The default of 10 leaves enough room.

## Provisioning

The transport creates nothing when the service starts. Create its topics and subscriptions at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. It provisions:

| Type                         | Resource                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `google-pubsub-topic`        | A topic for each message the bus handles, has message types for or lists with [`withSentMessages()`](/guide/provisioning#what-gets-provisioned), and one each for the service queue and the dead letter queue |
| `google-pubsub-subscription` | The subscriptions of those two queues, and one to each message the service handles                                                                                                                            |

A send-only bus only creates the topics of its messages. The topics of custom handlers are managed outside the bus, so they're subscribed to but not created. Provisioning can be repeated: it creates what's missing, and updates `ackDeadlineSeconds`, `messageRetentionSeconds` and the dead letter policy of a subscription when they differ. It can't change a subscription that has a filter, pushes its messages, or is attached to another topic, and throws `SubscriptionNotUsable`. Creating a topic or subscription takes Pub/Sub 5 to 10 seconds, and ten are created at a time.

Subscriptions never expire. By default Pub/Sub deletes one that nothing has read for 31 days.

**Provision a service before others send to it.** A topic only keeps messages for subscriptions that exist, so what's published before that is lost.

Provisioning needs `roles/pubsub.editor` on the project. It gives nobody a role, as that would need `roles/pubsub.admin`.

### Runtime permissions

`bus provision --dry-run --permissions` prints the roles the service needs once it's provisioned, in the `gcp-iam` format. Each is for one topic or subscription:

| Role                      | On                                                                                                            | Why                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `roles/pubsub.publisher`  | The topic of each message, or the project for a [scheduler](/guide/provisioning#schedulers-and-shared-stores) | Sending and publishing                                                      |
| `roles/pubsub.publisher`  | The topics of the service queue and the dead letter queue                                                     | Retrying and dead-lettering                                                 |
| `roles/pubsub.subscriber` | The service's subscriptions                                                                                   | Receiving                                                                   |
| `roles/pubsub.viewer`     | The service's subscriptions, and that of the dead letter queue                                                | The [check at startup](#checks-at-startup), and retrying and dead-lettering |
| `roles/pubsub.viewer`     | The topic of each message, only [with `sentMessages`](/guide/provisioning#checking-the-messages-a-bus-sends)  | Checking that it exists                                                     |

The entries with a `member` are for **Google's own account**, `service-PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com`. It needs `roles/pubsub.publisher` on the dead letter queue's topic and `roles/pubsub.subscriber` on the service's subscriptions, to [move a message there itself](#messages-that-crash). Nothing tells you when it doesn't have them: Pub/Sub just goes on delivering.

These aren't in the plan:

- A service that replies needs `roles/pubsub.publisher` on the `<queue>.queue` topic of each service it replies to.
- To use `bus failed`, you need `roles/pubsub.subscriber` on the dead letter queue's subscription, `roles/pubsub.viewer` on that and the service queue's, and `roles/pubsub.publisher` on the service queue's topic.

### Checks at startup

`initialize()` checks that each of the service's subscriptions exists and is attached to the right topic, and throws `ResourcesNotProvisioned` naming those that aren't. A topic that was deleted and created again needs its subscriptions deleted and provisioned again: Pub/Sub leaves them attached to `_deleted-topic_`.

That's one request for each subscription, ten at a time.

If you turn the check off with `withResourceVerification(false)`, the transport doesn't learn the deadline that the subscriptions really have, and goes by `ackDeadlineSeconds`. Provision again after you raise it, or messages are delivered again while they're handled. Retrying needs `roles/pubsub.viewer` either way.

### Pruning

[`bus prune`](/guide/pruning) finds the service's subscriptions to messages it no longer handles. With `--apply` it deletes them, **and the messages in them are lost**. It needs `roles/pubsub.editor` on the project.

It only removes subscriptions named `<queue>.from.…` that have the label `created-by: bus`. One that you made with such a name is left, with a warning.

## Limits

The transport [refuses](/guide/message-attributes#attributes-the-broker-refuses) a message with any of these with `MessageNotSendable`, before anything is sent or stored:

- **Over 9.98 MB**, with its attributes. Pub/Sub allows 10 MB. Keep large payloads elsewhere, such as in Cloud Storage, and send a reference to them.
- **Over 88 attributes.** Pub/Sub allows 100, and the rest is room for what a retry or a dead letter adds. A header takes one, and so do `messageId`, `correlationId`, `sentAt`, `replyTo`, all of the message's `attributes` together, and all of its `stickyAttributes`. A value over 1,024 bytes takes one for each 1,024.
- A header whose name is empty or over 256 bytes.

Another sender can use all 100. If such a message fails, it can't be retried and is dead-lettered instead, with as much of its failure as there's room for.

## Requests, quotas and cost

[Google bills Pub/Sub](https://cloud.google.com/pubsub/pricing) by the bytes that are sent and received, and counts each request as 1 KB at least.

- **Receiving:** a request that waits for a message is open for each subscription, and Google ends it after about 20 seconds without one. An instance of a service that handles 50 messages makes about 6.8 million requests a month while there's nothing to do. With a backlog, one request gets up to 100 messages.
- **Sending:** one request for each message.
- **Settling:** messages that are handled at the same moment are acknowledged together.
- **Messages nobody handles:** Google bills for storing them once they're a day old. When you remove a handler, its subscription goes on collecting messages until you run [`bus prune`](#pruning).

[Google's quotas](https://docs.cloud.google.com/pubsub/quotas) are for a whole project, and these are the ones to watch:

- **10,000 subscriptions.** A service has one for each message it handles, and one or two more, so 200 services that handle 50 messages each reach it.
- **6,000 administrator requests a minute.** Each instance makes one for each subscription when it starts, so about 115 instances that handle 50 messages can start in the same minute. One that keeps retrying makes up to 120 a minute to check the queue, and the same for the dead letter queue, so 50 instances that do use up the quota. For 10 seconds after a message that was abandoned arrives, it can be 600 a minute. Without quota left, messages aren't lost, but they can be handled twice. If you run that many, ask Google to raise the quota.

## Message attributes

The body is the serialized message. `messageId`, `correlationId`, `sentAt` and `replyTo` are Pub/Sub attributes, and `attributes` and `stickyAttributes` are one each, as JSON. [Transport headers](/guide/middleware#transport-headers) are attributes under their own names.

Pub/Sub's own id is `TransportMessage.id`. It's another one for each retry.

## Replies

A [reply](/guide/workflows/request-reply) is sent straight to the requester's `<queue>.queue` topic, so no other service receives it. The return address is that topic's path, such as `projects/shop/topics/billing.queue`, so services in different projects can reply to each other. One that isn't the topic of a queue is refused with `ReturnAddressInvalid`. If Google refuses the reply, the error is `GooglePubSubReplyFailed`, which doesn't say where the reply was going, since whoever sent the request chose that.

## Closing

A bus that stops with a backlog takes about 5 seconds: it waits for the requests in progress, then puts back what it had read ahead, so that another instance gets it at once. If a request takes longer than that, its messages come back after `ackDeadlineSeconds`.

When Pub/Sub doesn't answer while the bus is disposed, the transport ends its requests as soon as the bus' [time to close](/getting-started/shutting-down#what-dispose-waits-for) is up. The process can then end. If it keeps running, the operating system closes the connection later.

## Running it locally

Google's emulator runs in Docker:

```sh
docker run --rm -p 8085:8085 \
  gcr.io/google.com/cloudsdktool/google-cloud-cli:596.0.2-emulators \
  gcloud beta emulators pubsub start --host-port=0.0.0.0:8085
```

Set `PUBSUB_EMULATOR_HOST=localhost:8085` for your service, and `GOOGLE_CLOUD_PROJECT` to any name. The transport then needs no credentials. Everything in the emulator is lost when it stops. When provisioning or checking resources for the first time, an unreachable emulator fails within about five seconds and names the configured address. Check that the emulator is running and that the address in `PUBSUB_EMULATOR_HOST` matches its port.

It isn't Pub/Sub, so test on a real project before you go live. The emulator:

- doesn't check roles
- accepts attributes without a name, which Pub/Sub refuses
- creates topics and subscriptions at once, and delivers messages faster
- counts deliveries exactly

## See also

- [Provisioning](/guide/provisioning)
- [Retries and dead letters](/guide/recoverability)
- [`GooglePubSubTransportConfiguration`](/api/bus-google-pubsub/interfaces/GooglePubSubTransportConfiguration) in the API reference
