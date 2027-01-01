---
title: Azure Service Bus
titleTemplate: ':title in TypeScript | @node-ts/bus'
description: Send events and commands between TypeScript services on Azure Service Bus, with retries and dead letters, using @node-ts/bus-azure-service-bus.
---

# Azure Service Bus

[Azure Service Bus](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-messaging-overview) is Microsoft's managed message broker. `@node-ts/bus-azure-service-bus` sends each message to a topic of its own, and each service receives from its own queue, which a subscription on every topic it handles forwards into. Failed messages are retried after the delay your [recoverability policy](/guide/recoverability) chooses, and `bus provision` creates the topics, queues and subscriptions at deploy time. This page covers installing, configuring and provisioning it.

<PackageBadge pkg="bus-azure-service-bus" />

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-azure-service-bus @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-azure-service-bus @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-azure-service-bus @node-ts/bus-core
```

:::

Configure an `AzureServiceBusTransport` and pass it to the bus configuration:

<<< @/snippets/azure-service-bus.ts

The namespace must be on the Standard or Premium tier. The Basic tier has no topics or forwarding, so `provision()` throws `AzureServiceBusTierNotSupported` on it.

## Configuration

| Option                           | Default       | Description                                                                                                                                                                                                                                                                            |
| -------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`                      |               | The service queue to read messages from. It's also the name of the service's subscription on each topic, shortened and hashed when it's over 50 characters.                                                                                                                            |
| `connectionString`               |               | A connection string for the namespace. Give this, or `fullyQualifiedNamespace` and `credential`.                                                                                                                                                                                       |
| `fullyQualifiedNamespace`        |               | The namespace's host name, such as `my-namespace.servicebus.windows.net`, used with `credential`.                                                                                                                                                                                      |
| `credential`                     |               | A Microsoft Entra ID `TokenCredential`, such as `new DefaultAzureCredential()` from `@azure/identity`.                                                                                                                                                                                 |
| `deadLetterQueueName`            | `dead-letter` | Where messages go once they're out of attempts. Every service shares the default, so give each its own.                                                                                                                                                                                |
| `lockDuration`                   | `PT1M`        | How long a received message is locked to the service, as an ISO 8601 duration of at most 5 minutes. Set on the service queue.                                                                                                                                                          |
| `maxAutoLockRenewalDurationInMs` | `300000`      | How long the transport keeps renewing the lock of a message that's being handled. A handler that runs longer loses the lock, and the message is delivered again. `0` turns renewal off.                                                                                                |
| `maxDeliveryCount`               | `10`          | How many deliveries Service Bus allows before it dead-letters a message itself. Each retry is a new copy, so this only catches messages that [crash the process](/guide/recoverability#messages-that-never-finish), lose their locks or are being throttled. Set on the service queue. |
| `resolveTopicName`               |               | Maps a message name to its topic. By default a leading `@` is dropped, and characters Service Bus doesn't allow become `-`, so `@acme/orders/order-placed` is sent to `acme-orders-order-placed`.                                                                                      |
| `verifySubscriptions`            | `false`       | Whether `initialize()` also checks the dead letter queue, and that the service's subscriptions exist and forward to its queues, which needs the Manage right. See [checks at startup](#checks-at-startup).                                                                             |

The transport creates a `ServiceBusClient` from the configuration, and a `ServiceBusAdministrationClient` when it provisions. Pass your own as the constructor's second and third arguments to share a client between transports, or to point them somewhere else, such as [the emulator](#running-service-bus-locally). The transport doesn't close a client it's given, so close it yourself after `bus.dispose()`, or the process stays up.

When the bus is disposed and Service Bus doesn't answer, the transport closes its connection after 20 seconds, or as soon as the bus' [time to close](/getting-started/shutting-down#what-dispose-waits-for) is up. Messages it was still settling are delivered again once their locks expire. Settling or sending a message after that rejects with `AzureServiceBusTransportDisposed`, or the SDK's own error. The SDK's own timers can still keep the process running for up to about 95 seconds after that, so call `process.exit()` if it has to end sooner.

The transport receives `concurrency` messages at a time in peek-lock mode, and renews each one's lock while it's being handled. Renewal ends after `maxAutoLockRenewalDurationInMs`, or if Service Bus closes the link the message arrived on, which it may do during maintenance. A handler that outlives its lock gets the message delivered again, possibly while it's still running, so keep handlers short or [idempotent](/guide/idempotent-handlers), and set a `lockDuration` longer than they usually take. When the bus stops, messages that were delivered but not yet handled are abandoned, so Service Bus delivers them again straight away.

If the connection drops while a message is being handled, the message is still completed, retried or dead-lettered once the client reconnects. If it can't settle a message, it logs `Could not settle message` with the error. When Service Bus doesn't answer, that's `AzureServiceBusOperationTimedOut`, after up to 10 seconds for each call. When the connection is refused, the call fails within milliseconds with the SDK's own error instead, so even a short outage can make a handler that had finished run again. The message is delivered again once its lock expires, but the SDK can keep renewing the lock after a failed settle, for up to `maxAutoLockRenewalDurationInMs` (5 minutes by default), so it can take that long.

A message the bus has stored, with [the outbox](/guide/outbox) or a delay, has 10 seconds to be sent before the bus tries again later. The SDK makes no more attempts after that, so a message that couldn't be sent while the connection was down isn't sent twice once it's back. One that was already written to a connection that stopped answering can't be taken back. If that connection recovers after about 30 seconds, the message can arrive twice, and the receiving service's [inbox](/guide/outbox) handles it once. The same can happen when the connection is lost if you pass a client whose `retryDelayInMs` is under 10 seconds.

## Topology

For a service queue called `<queue>`, the transport uses:

- a topic for each message, named by `resolveTopicName`. `send()` and `publish()` both send to it.
- `<queue>`, the service queue.
- a subscription called `<queue>` on the topic of each message the service handles, and on each `topicIdentifier` of a [custom handler](/guide/messages/system-messages), that forwards every message into the service queue. Messages that no service subscribes to are dropped by their topic.
- the dead letter queue. The service queue and its subscriptions forward their own dead letters to it.

## Retries and dead-lettering

When the recoverability policy retries a message, the transport schedules a copy of it on the service queue for the delay the policy chose, then completes the original. The copy has one more failed attempt in its `failedAttempts` application property, and a native message id of the bus' message id, the original's sequence number and the attempt, such as `9c1f…:1042:3`, so [duplicate detection](https://learn.microsoft.com/azure/service-bus-messaging/duplicate-detection) doesn't drop it. The copy is scheduled before the original is completed, so if completing fails the message is handled twice rather than lost. The same can happen if the call that schedules a delayed retry times out: Service Bus may still have accepted the copy, and the original isn't completed, so both can be delivered. If the original's lock can't be renewed first, no copy is made, and Service Bus delivers the original again once its lock expires. If Service Bus doesn't accept the copy within 10 seconds, such as when it throttles the namespace, the transport abandons the original. It's delivered again at once, without the failed attempt counted, and only Service Bus' own `maxDeliveryCount` limits how often that happens. The transport logs a warning when it receives a message for the last time its configured `maxDeliveryCount` allows, so keep that the same as the queue's if you create the queue yourself.

A `timeToLive` set by another sender isn't copied. It limits how long a message waits to be received, and Service Bus could otherwise drop a message between retries. A default time to live on the service queue still applies to each copy.

When the policy dead-letters a message, the transport uses Service Bus' dead-lettering, with the error's name as the dead letter reason, its message as the description, and the [failure metadata](/guide/recoverability#failure-metadata) in a `bus-failure` application property. The service queue forwards it to the dead letter queue, with its attributes and headers. Its `failedAttempts` is reset to 0, so a message moved back to the service queue gets all its attempts again: [Handling dead letters](/guide/dead-letters#azure-service-bus) has a script that does it. A message that Service Bus dead-letters itself after `maxDeliveryCount` deliveries reaches the same queue without failure metadata.

`bus-failure` is shortened or left out when a message's own properties [leave too little room for it](#size).

A message that can't be forwarded doesn't reach the dead letter queue. When the queue it's forwarded to is full, disabled or deleted, Service Bus moves it to the [transfer dead letter queue](https://learn.microsoft.com/azure/service-bus-messaging/service-bus-dead-letter-queues#path-to-the-transfer-dead-letter-queue) of the subscription or queue it was forwarded from:

- `<topic>/Subscriptions/<subscription>/$Transfer/$DeadLetterQueue` for a message on its way to the service queue
- `<queue>/$Transfer/$DeadLetterQueue` for a dead letter on its way from the service queue to the dead letter queue

Nothing reads these queues, so monitor the `TransferDeadLetterMessageCount` of each subscription and service queue, and send the messages again once the cause is fixed.

## Provisioning

The transport creates nothing when the service starts. Create its entities at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. It provisions:

| Type                             | Resource                                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `azure-service-bus-topic`        | A topic for each message the bus handles, has message types for or lists with [`withSentMessages()`](/guide/provisioning#what-gets-provisioned)                                                               |
| `azure-service-bus-queue`        | The dead letter queue, then the service queue with its `lockDuration`, `maxDeliveryCount` and `forwardDeadLetteredMessagesTo`                                                                                 |
| `azure-service-bus-subscription` | A subscription on the topic of each message the service handles, and on each custom handler's `topicIdentifier`, with `forwardTo` the service queue and `forwardDeadLetteredMessagesTo` the dead letter queue |

A send-only bus only creates the topics of its messages. The topics of custom handlers are managed outside the bus, so they're subscribed to but not created. Provisioning is idempotent: an entity that exists is left as it is, except that the settings in the table are updated when they differ. Provisioning needs the Manage right, or the Azure Service Bus Data Owner role, on the namespace: Service Bus only lets an identity that can manage both a subscription and the queue it forwards to set up the forwarding.

Provisioning never removes anything, and [`bus prune`](/guide/pruning) doesn't support Azure Service Bus yet: it says there's nothing to prune without checking. A subscription for a message the service no longer handles stays until you delete it from the message's topic. Until then its messages are [retried and then dead-lettered](/guide/recoverability#leftover-subscriptions), as the service has no handler for them.

### Runtime permissions

Once provisioned, the service doesn't need the Manage right. `bus provision --dry-run --permissions` prints the role assignments it needs, in the `azure-rbac` format: each one has the role's name, its `roleDefinitionId` and a `scope` relative to the namespace's resource ID, such as `/queues/orders`, where `''` is the namespace itself.

| Role                            | Scope                                                                            | Why                                                            |
| ------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Azure Service Bus Data Receiver | the service queue                                                                | receiving and settling messages, and checking the queue exists |
| Azure Service Bus Data Sender   | the service queue                                                                | scheduling retries                                             |
| Azure Service Bus Data Sender   | the topic of each message, or the whole namespace for a scheduler                | sending and publishing                                         |
| Azure Service Bus Data Owner    | the dead letter queue and each subscribed topic, only with `verifySubscriptions` | reading them through the administration client at startup      |

Role assignments can't be scoped to a pattern of names, so a [scheduler](/guide/provisioning#schedulers-and-shared-stores) gets the Data Sender role on the namespace. Replies are sent to other services' queues, which aren't in the plan: give a service that replies the Data Sender role on the queues of the services it replies to. With a connection string, the equivalent shared access rights are Listen and Send on the service queue, and Send on the topics.

### Checks at startup

At `initialize()` the transport checks the service queue exists with a peek, which only needs the Listen right, and throws `ResourcesNotProvisioned` naming it if it doesn't. Service Bus doesn't let a client read a subscription that forwards, so checking the subscriptions and the dead letter queue needs the administration client, and with it the Manage right. Turn that on with `verifySubscriptions: true` for an identity that has it. A subscription that forwards elsewhere is reported as missing too, and provisioning again corrects it. The topics of messages the bus sends are checked with [`withResourceVerification({ sentMessages: true })`](/guide/provisioning#checking-the-messages-a-bus-sends), which only needs the Send right. Without it, a send-only bus checks nothing at startup. Sending to a topic that doesn't exist throws `ResourcesNotProvisioned`. When the service isn't allowed to send to it, the send throws the client's `ServiceBusError` with the code `UnauthorizedAccess`, and the transport adds the message, the topic and what to check to its text.

## Message attributes

The message's [`messageId`](/guide/message-attributes/message-id) is the native message id of the message as it's sent, and is also kept in a `messageId` application property, since each retry is a copy with its own native id. The `TransportMessage.id` is the native id. The correlation id and the return address are the native `correlationId` and `replyTo` fields, and the message's `$name` is its `subject`. `sentAt` is a `sentAt` application property, and `attributes` and `stickyAttributes` are application properties named `attributes.<key>` and `stickyAttributes.<key>`, keeping their types where [JavaScript has one](#types-from-other-platforms). The body is the serialized message, as UTF-8 bytes with the content type `application/json`.

[Transport headers](/guide/middleware#transport-headers) set by outgoing middleware are application properties under their own names. `messageId`, `sentAt`, `failedAttempts`, `bus-failure`, `DeadLetterReason`, `DeadLetterErrorDescription` and names starting `attributes.` or `stickyAttributes.` are reserved.

### Types from other platforms

A sender on another platform can write application properties of types that JavaScript has none for. The transport converts them as it receives a message, so a handler gets the same value on every attempt, and messages it sends inherit that value:

| Sent as                                                                          | Read as                                                    |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| A whole number JavaScript is exact for, up to 2^53 - 1 either way, or a fraction | A number                                                   |
| A larger 64-bit integer, such as a .NET `long` or `ulong`                        | A string of its digits, such as `'9288674231451649'`       |
| Any other larger whole number, such as a `double` of 1e300, or `NaN`             | A string, such as `'1e+300'`                               |
| A uuid, such as a .NET `Guid`                                                    | A string, such as `'00112233-4455-6677-8899-aabbccddeeff'` |
| A .NET `decimal`                                                                 | A string, such as `'19.95'`                                |
| A date, such as a .NET `DateTime`                                                | A number of milliseconds since the epoch                   |
| A .NET `TimeSpan` or `DateTimeOffset`                                            | Its number of ticks, which is a string over 2^53 - 1       |
| A .NET `Uri`                                                                     | A string                                                   |

The same integer property can be a number in one message and a string in the next, so convert it with `BigInt(value)` if it can be that large. The Azure client rounds integers up to 2^32 past 2^53 before the transport sees them, so the last digit of those can be wrong. A number over 2^53 - 1 that you send as an attribute is read as a string too.

The native message id and correlation id are always read as strings, and a binary one as its text, or as base64 if it isn't UTF-8. The application properties, message id and correlation id on `context.transportMessage.raw` are converted as well, but `raw._rawAmqpMessage` isn't, and its dates are `Date`s rather than numbers. Each retry is a copy with the converted values, so a message that's dead-lettered after a retry has those, and one that's dead-lettered on its first attempt has the types it was sent with.

### Size

A message, with its application properties, can be at most 256 KB on the Standard tier, or 1 MB by default on Premium. Service Bus rejects a larger one, and the transport throws `AzureServiceBusMessageTooLarge`, naming the message. Keep large payloads elsewhere, such as in blob storage, and send a reference to them.

Its attributes and headers have limits of their own. The transport [refuses](/guide/message-attributes#attributes-the-broker-refuses) a message with any of these, with `MessageNotSendable`, before anything is sent or stored:

- Attributes and headers over **56 KB** in all. Service Bus allows 64 KB, and the rest is room for the failure if the message is dead-lettered. A failure over 7,000 bytes, such as one with a long error in Chinese, is shortened to fit.
- An attribute or header that's text over **32,767 bytes**, or whose name is, with its prefix.
- One that isn't a string, number or boolean, or is a whole number that doesn't fit in 64 bits.
- A `messageId` over **128 characters**.

They include the [sticky attributes](/guide/message-attributes#attributes-the-broker-refuses) and correlation id of the message being handled, which its sender chose. `AzureServiceBusMessageTooLarge` is a `MessageNotSendable` too.

Other senders can fill all 64 KB, which leaves little or no room for what the transport adds to a message that fails. The transport estimates what its properties take, rounding up, and:

- **When it's dead-lettered**, shortens the failure to the room that's left: first the error's stack, then its message. With a long error message, there's no stack from about 61 KB of properties. From about 63 KB there's no `bus-failure` or description, only the dead letter reason. The transport then logs a warning with the message's id and the whole failure.
- **When it's retried**, dead-letters the message instead if its copy would be too large, with the error its handler threw. The bus logs a warning that says why it wasn't retried. A copy can be larger than the original, since it has `failedAttempts` too, and some [types from other platforms](#types-from-other-platforms) take more room as strings. For example, a uuid takes 17 bytes, but 38 as a string.

If Service Bus refuses such a dead letter as too large when you move it back to the service queue, remove its `bus-failure`, `DeadLetterReason` and `DeadLetterErrorDescription` properties first, as [this script](/guide/dead-letters#azure-service-bus) does. Its attributes and headers are unchanged.

## Replies

A [reply](/guide/workflows/request-reply) from `ctx.reply()` is sent straight to the requester's queue, not to the reply's topic, so no other service receives it. The queue is the request's return address, its `replyTo` field, which is the `queueName` of the bus that sent it, in the same namespace. A reply to a queue that doesn't exist throws `EndpointNotFound`, which the default recoverability policy dead-letters at once.

## Sessions

The transport doesn't use [sessions](https://learn.microsoft.com/azure/service-bus-messaging/message-sessions), so messages are handled in any order. A queue or subscription with sessions turned on can't forward its messages, so it can't be used with this topology.

## Running Service Bus locally

Microsoft's [Service Bus emulator](https://learn.microsoft.com/azure/service-bus-messaging/overview-emulator) runs in Docker with a SQL Server container, and needs about 2 GB of RAM. Its AMQP endpoint and its management API are on different ports, so give the transport clients for each:

<<< @/snippets/azure-service-bus-emulator.ts

The emulator holds at most 50 queues and topics, takes at most 10 connections, which is one per client, and keeps messages for at most an hour. Its entities are lost when it restarts.

## See also

- [Provisioning](/guide/provisioning)
- [Retries and dead letters](/guide/recoverability)
- [`AzureServiceBusTransportConfiguration`](/api/bus-azure-service-bus/interfaces/AzureServiceBusTransportConfiguration) in the API reference
