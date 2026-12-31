---
title: Retries and dead letters
titleTemplate: ':title for failed messages | @node-ts/bus'
description: Error handling for messages. Retry a failed message with exponential backoff, decide when it goes to the dead letter queue, and read why it failed.
---

# Retries and dead letters

When a handler throws, the bus asks its recoverability policy what to do with the message: retry it after a delay, or move it to the dead letter queue. This page covers the default policy, writing your own, failing a message from a handler, messages that crash the process, and the failure metadata on every dead-lettered message.

Retrying helps when messages fail because of race conditions, a service being unavailable, or contention with other messages being handled at the same time. Those failures usually clear up on a later attempt. A message that fails every time, such as because of a bug or data that was changed by hand, is a poison message: once it's out of attempts, it goes to the dead letter queue, where it can be inspected and replayed once the problem is fixed.

<Diagram src="/diagrams/message-flow.svg" alt="A failed message is returned to the queue after the policy's delay, and goes to the dead letter queue once it's out of attempts." />

## Error handling, step by step {#how-a-failed-message-is-settled}

Once the incoming middleware and every handler of a message have finished, the bus settles the message on the transport exactly once:

- When everything succeeded, the message is deleted.
- When a handler or middleware called `failMessage()`, the message goes to the dead letter queue, even if something then threw. The policy isn't asked. The same goes for a message that doesn't match its [schema](/guide/messages/schemas#when-a-message-doesn-t-match), which no handler gets.
- When something threw, or `returnMessage()` was called, the policy decides. `retry(delay)` returns the message to the queue, to be handled again after `delay` milliseconds. `deadLetter()` moves it to the dead letter queue.

The bus, not the transport, counts the attempts and decides when a message is out of them, so every transport behaves the same. Each retry goes back through the queue, even with a delay of 0, so other messages are handled in the meantime.

## The default retry policy {#the-default-policy}

By default the bus uses `defaultRecoverability()`. It handles a message up to 10 times, waiting an exponentially growing delay between attempts, from 5 ms to about 33 minutes, so the last attempt is about 41 minutes after the first. Each delay varies randomly by up to 10%, so messages that fail together, such as on a deadlock, don't keep retrying at the same moment.

Pass options to change the number of attempts, the delay, and the errors that are never worth retrying:

<<< @/snippets/recoverability.ts#default

| Option          | Default                | Description                                                                                                               |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `maxAttempts`   | `10`                   | How many times a message is handled before it's dead-lettered, counting the first attempt. `1` never retries.             |
| `delay`         | `exponentialBackoff()` | The delay before each retry: a number of milliseconds, or a function of how many times the message has failed so far.     |
| `unrecoverable` | `[]`                   | Error classes that retrying can't fix, such as validation errors. A message that fails with one is dead-lettered at once. |

An unrecoverable error is found wherever it is in the error the bus caught: thrown by any of the message's handlers, inside a workflow handler's failure, or as the `cause` of another error. The errors in `ALWAYS_UNRECOVERABLE` are dead-lettered at once too, whatever `unrecoverable` is: the [reply](/guide/workflows/request-reply#the-return-address) errors `DelayedReplyNotSupported`, `ReturnAddressMissing`, `ReturnAddressInvalid` and `EndpointNotFound`, `MessageNameMismatch`, for sending a message whose static `NAME` [isn't its `$name`](/guide/messages#as-a-class), `ReceivedMessageNotSendable`, for sending a message with a schema [as it was received](/guide/messages/schemas#input-and-output), and `WorkflowKeyChanged`, for a workflow handler that [changes the workflow's key](/guide/workflows/creating-a-workflow#what-can-be-a-key). No retry can fix these.

If something in `unrecoverable` isn't a class, such as the `undefined` left by importing one that no longer exists, `defaultRecoverability()` throws `UnrecoverableErrorTypeInvalid`, which names its position. Otherwise the policy would fail for every message, and each would be dead-lettered on its first failure.

A handler that sends a message the broker would refuse, such as one with a [sticky attribute](/guide/message-attributes#attributes-the-broker-refuses) it can't hold, runs to its end, and then the message being handled fails with `MessageNotSendable`. That's retried by default, since an instance with another configuration may be able to send it. To dead-letter the message being handled on its first failure instead, add it to `unrecoverable`:

<<< @/snippets/recoverability.ts#not-sendable

## Writing your own retry policy {#custom-policies}

A policy is a plain function. It gets the `error`, the `message`, its `attributes`, and `failedAttempts`, which counts this failure, so it's `1` the first time a message fails. It returns `retry(delay)` or `deadLetter()`. Use `causedBy()` to look for a type of error, since the error from handlers is a `HandlerDispatchRejected` that lists each handler's error. Always stop retrying at some point: the policy also gets [messages with no handler](#messages-with-no-handler), which may never succeed. The one failure that a policy can't dead-letter is `WorkflowKeyHeld`, when [another message still holds the key](/guide/workflows/creating-a-workflow#while-another-message-holds-the-key) of the workflow that a message starts.

<<< @/snippets/recoverability.ts#custom

Since it's a function, test it by calling it:

<<< @/snippets/recoverability.ts#testing

A policy that throws is treated as a bug: the error is logged and the message is dead-lettered, so it's kept without being retried in a tight loop.

## Failing and returning messages

A handler that knows a message will never succeed can send it straight to the dead letter queue with `ctx.failMessage()`. The message is dead-lettered once the handler returns, and isn't retried even if the handler then throws:

<<< @/snippets/recoverability.ts#fail-message

`ctx.returnMessage()` asks for the message to be retried without failing the handler. It counts as a failed attempt, so the policy decides the delay, and dead-letters the message once it's out of attempts, with a `ReturnMessageRequested` error.

Both act when handling finishes, not when they're called, and the handler keeps running. Like a handler that throws, a handler that calls either has the messages it sent dropped, even if it then resolves, and a workflow handler's state changes aren't saved: the message will be dead-lettered or handled again, so they'd be wrong or sent twice. [Incoming middleware](/guide/middleware#validating-messages) can call them too.

::: warning Other handlers of the same message
The handlers of a message share one outbox, so when one of them throws or calls `failMessage()` or `returnMessage()`, the workflow state the others saved and the messages they sent are dropped too, and aren't saved or sent twice when the message is retried. What a handler writes to your own database is kept, though, unless it's written in the [transactional outbox](/guide/outbox)'s transaction.
:::

## Messages with no handler

A message the bus has no handler for fails with a `HandlerNotRegistered` error, which the policy retries and then dead-letters like any other. This keeps messages during a rolling deployment: `bus provision` subscribes the queue to a new message before every instance handles it, so an old instance can read it first. It returns the message to the queue, for a new instance to take.

A message counts as handled when any handler, workflow or [custom handler](/guide/messages/system-messages) takes it, so a workflow's `when` handler that finds no running instance still deletes it. The bus logs one warning for each message name it has no handler for, not one per attempt, and another each time a message reaches a multiple of 100 attempts, which means the policy may never stop retrying it. After 1,000 names, new ones are only logged at debug.

### How long a deployment can take

With the default policy, a message's last attempts are about 98 seconds, 8 minutes and 41 minutes after its first. So a deployment that replaces every old instance within about 36 minutes, which allows for the random variation, doesn't lose or dead-letter a message for want of a handler. Some limits to know about:

- The time counts from when the message is first read, not from the start of the deployment.
- Old and new instances share the attempts. If only the old ones read a message until its last attempt, that's the first time its handler runs, and if it fails there the message is dead-lettered without a retry.
- A message can wait about 33 minutes between its last two attempts, even if the deployment finishes in the meantime.
- If old and new instances run together for longer, such as in a slow canary release, some messages are only read by old instances and end up in the dead letter queue. Where any instance is as likely as another to read each attempt, as on Postgres, about 1 message in 1,000 uses all 10 attempts on old instances when half are old, 1 in 18 when three quarters are, and 1 in 3 when 9 in 10 are. It's rarer on RabbitMQ and Redis, which give messages to waiting instances in turn. [Replay them](/guide/dead-letters) once the deployment is done.

A policy with fewer attempts or shorter delays covers less: 5 attempts a second apart last 4 seconds. To give messages with no handler longer than other failures, wrap your policy:

<<< @/snippets/recoverability.ts#unhandled-policy

On Amazon SQS, make the delays longer rather than going past 14 attempts, since the queue's [redrive policy](#the-sqs-redrive-policy) moves a message after 15 receives. Messages waiting to be retried also count towards its [limit on messages in flight](/transports/amazon-sqs#messages-waiting-to-be-retried).

### Leftover subscriptions

Provisioning never removes a subscription, so a queue stays subscribed to a message after you delete its last handler. Each of those messages is now retried, then moved to the dead letter queue. To find them, use any of these:

- On Amazon SQS, RabbitMQ, Google Cloud Pub/Sub and NATS, [`bus prune`](/guide/pruning) lists them. It changes nothing without `--apply`.
- On the other transports, compare the queue's subscriptions with those [`bus provision --dry-run`](/guide/provisioning) lists for the service. One it doesn't list is left over, unless you made it by hand.
- The service logs a `No handlers were registered for message` warning with the `messageName`. Versions before 2.0 log the same text as an error, but their default logger only prints it when `DEBUG` is set.
- Their dead letters have a `HandlerNotRegistered` error that names the message.

::: warning Subscriptions made by hand
A [custom handler](/guide/messages/system-messages) without a `topicIdentifier` may get its messages through a subscription you made yourself. `bus provision --dry-run` never lists it, so check your custom handlers before you remove anything. `bus prune` refuses to run for such a bus by default.

For other buses, `bus prune --apply` [removes subscriptions made by hand](/guide/pruning) to topics or exchanges the bus doesn't handle, so name each one to keep with `--keep`.
:::

Once no running version of the service handles the message, remove the subscription. On Amazon SQS, RabbitMQ, Google Cloud Pub/Sub and NATS, `bus prune --apply` does it. To do it by hand:

| Transport                                          | How to remove it                                                                                                                                                                                                              |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Amazon SQS](/transports/amazon-sqs)               | List the queue's subscriptions with `aws sns list-subscriptions --query "Subscriptions[?Endpoint=='<queue ARN>']"`, then `aws sns unsubscribe --subscription-arn <ARN>`. If other tooling manages them, remove it there       |
| [RabbitMQ](/transports/rabbitmq)                   | List the bindings with `rabbitmqctl list_bindings source_name destination_name`, then unbind the message's exchange from the queue on the queue's page of the management UI. Keep the binding to the exchange named `<queue>` |
| [Azure Service Bus](/transports/azure-service-bus) | Delete the subscription named after the queue from the message's topic, in the Azure portal or with `az servicebus topic subscription delete`                                                                                 |
| [Google Cloud Pub/Sub](/transports/google-pubsub)  | Delete the subscription named `<queue>.from.<topic>`, in the Google Cloud console or with `gcloud pubsub subscriptions delete`                                                                                                |
| [Postgres](/transports/postgres)                   | `delete from "<schema>".transport_subscriptions where queue = '<queue>' and message_name = '<$name>'`                                                                                                                         |
| [Redis](/transports/redis)                         | `SREM 'bus:subscriptions:<$name>' <queue>`                                                                                                                                                                                    |
| [NATS](/transports/nats#pruning)                   | `nats consumer edit bus-messages <queue>`, with a `--filter` for each subject to keep. That deletes the message's unread copies for this service                                                                              |

Messages already in the queue are still retried and dead-lettered.

### Discarding them

To delete messages with no handler instead, choose which with `withUnhandledMessages()`. Naming them, such as those of a subscription you can't remove yet, still protects every other message during a deployment:

<<< @/snippets/recoverability.ts#discard-unhandled

The function gets any message that has no handler, including those from other systems, so `$name` may be missing. Only returning `true` discards the message, and if the function throws, the message is kept. `discard: true` deletes them all, so a rolling deployment can lose messages. The function can't be async: if it returns a promise, the message is kept. The bus logs a warning the first time it deletes a message of each name, so look for names you didn't expect. After 1,000 names, new ones are only logged at debug. [Middleware](/guide/middleware) sees a discarded message as handled.

To keep them without retrying, add `HandlerNotRegistered` to the policy's `unrecoverable` errors, which dead-letters them at once.

## Messages that never finish

The policy is only asked once handling a message has failed. A message that kills the process, such as by using up its memory, never gets that far, so the broker delivers it again. The same happens to a message whose handler hangs, or always takes longer than [it may](/guide/long-running-processes#how-long-a-handler-can-take).

The bus counts these deliveries apart from failed attempts. **After 10 of them in a row, the message goes to the dead letter queue** without its handlers running again. Its error is `MessageAbandoned`, and its `failedAttempts` only counts the failures the policy saw. Change the limit with `withAbandonedMessageLimit()`, or pass `Infinity` to turn it off:

<<< @/snippets/recoverability.ts#abandoned-message-limit

- **Once two deliveries in a row didn't finish, each new one logs a warning** with the message's name, its id, and how many there were. Alert on it, since it's the first sign of a message that crashes the service.
- **A message's last attempt runs apart from others that are on theirs.** A crash also ends the messages that were being handled beside the one that caused it, so their counts go up too. The bus gives one message at a time its last attempt, for up to a minute, and puts the others back in the queue for a few seconds.
- **Retrying a message sets the count back to 0**, so the limit never cuts a policy short.
- **On RabbitMQ, use a limit of 2 or more.** Stopping the bus can count once for a message that it had received but not handled yet, so with a limit of 1, that message is dead-lettered without ever being handled.
- **A message with `MessageAbandoned` may have been handled.** If the connection to the broker or database is lost during its last attempt, its handler can still finish, but the message can't be settled any more. Check that before you replay it, unless its handlers are [idempotent](/guide/message-attributes/message-id).
- No [middleware](/guide/middleware) runs for a message that's dead-lettered this way, since it could be what crashes. So there's no [OpenTelemetry](/guide/opentelemetry) span for it either.

::: warning Crashes that aren't a message's fault
The bus can't tell why a process stopped. If a service crashes over and over for another reason, such as a memory limit that's too low, healthy messages that were being handled each time can reach the limit too. They're kept in the dead letter queue: [replay them](/guide/dead-letters) once the service is stable. A deployment or a restart now and then doesn't come close to the limit.
:::

What counts as a delivery that didn't finish depends on the transport:

| Transport                                                                                 | Counted when                                                                                                                  | Who dead-letters it                                                                        |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [RabbitMQ](/transports/rabbitmq#messages-that-never-finish)                               | The process stopped, the connection was lost, or the broker's `consumer_timeout` passed. Stopping the bus counts once at most | The bus, after 10                                                                          |
| [Postgres](/transports/postgres), [Redis](/transports/redis) and [NATS](/transports/nats) | The message wasn't settled or renewed within `visibilityTimeoutMs`, or `ackWaitMs` on NATS                                    | The bus, after 10                                                                          |
| [Amazon SQS](/transports/amazon-sqs) and [Lambda](/transports/sqs-lambda)                 | It can't be told from a failed attempt                                                                                        | SQS, after [`maxReceiveCount`](#the-sqs-redrive-policy) receives, without failure metadata |
| [Azure Service Bus](/transports/azure-service-bus)                                        | It can't be told from a delivery that was throttled                                                                           | Service Bus, after `maxDeliveryCount` deliveries, without failure metadata                 |
| [Google Cloud Pub/Sub](/transports/google-pubsub)                                         | The message wasn't acknowledged or renewed within `ackDeadlineSeconds`. Google's count is approximate                         | The bus, after 10                                                                          |

A slow handler doesn't count, since the bus [renews its message](/guide/long-running-processes#how-long-a-handler-can-take) for up to 5 minutes. One that never finishes counts each time that has passed, so its message is dead-lettered after about 55 minutes, or 80 on Amazon SQS. Give the calls it makes a timeout, or lower `withMaxLeaseRenewal()`, to have it tried again sooner.

The transport reads a message before the bus gets it, so a message that crashes the process while its body is being parsed isn't covered.

## Failure metadata

Every message the bus dead-letters carries a `bus-failure` header with why and where it failed, as one JSON value:

| Field            | Description                                                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `error`          | The error's `name` (its class, such as `TypeError`, up to 200 characters), `message` (up to 1,000 characters) and `stack` (up to 4,000) |
| `failedAttempts` | How many times handling the message failed, counting the last failure                                                                   |
| `endpoint`       | The `endpointName` of the transport, which is the queue of the service that couldn't handle it                                          |
| `messageId`      | The message's [`messageId`](/guide/message-attributes/message-id), if it's a string                                                     |
| `failedAt`       | When it was dead-lettered, as an ISO 8601 timestamp                                                                                     |

A message that was failed with `failMessage()` without anything throwing has a `FailMessageRequested` error, and one that no handler took has a `HandlerNotRegistered` error that names it. The message keeps its attributes and headers. Read the header with `fromFailureHeader()`:

<<< @/snippets/recoverability.ts#read-failure

| Transport                                          | Where the header is                                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [RabbitMQ](/transports/rabbitmq)                   | an AMQP header on the dead-lettered message                                                                                               |
| [Amazon SQS](/transports/amazon-sqs)               | an SQS message attribute on the dead-lettered message. The SNS envelope in its body, with the message's attributes, is kept               |
| [Azure Service Bus](/transports/azure-service-bus) | an application property on the dead-lettered message, which the service queue forwards to the dead letter queue with its other properties |
| [Google Cloud Pub/Sub](/transports/google-pubsub)  | a `bus-failure` attribute on the dead-lettered message, split into several when it's over 1,024 bytes                                     |
| [Redis](/transports/redis)                         | a `bus-failure` field of the entry in the queue's dead letter stream                                                                      |
| [NATS](/transports/nats)                           | a header of the message in the dead letter stream                                                                                         |
| In-memory queue                                    | the dead-lettered message's `raw.headers`                                                                                                 |

Transports also add it to messages they dead-letter themselves because they can't be read. The exception is an unreadable record in a [Lambda batch](/transports/sqs-lambda#records-that-can-t-be-read), which SQS moves itself. Azure Service Bus [shortens it or leaves it out](/transports/azure-service-bus#size) for a message with almost 64 KB of properties. `bus-failure` is reserved, so outgoing middleware can't set it.

## Replaying dead-lettered messages

Once the cause is fixed, replay the messages, or remove them:

```sh
npx bus failed list dist/bus-configuration.js --source dead-letters
npx bus failed replay dist/bus-configuration.js --source dead-letters --all
```

That only touches this service's messages, also when services share the queue. [Handling dead letters](/guide/dead-letters) has what to check first, and what differs on each broker. A replayed message gets all its attempts again, except perhaps after an [SQS redrive](/guide/dead-letters#amazon-sqs-redrive).

## Receivers

A [receiver](/transports/sqs-lambda) such as AWS Lambda applies the same policy. A message that's retried is returned to the transport with the policy's delay (on SQS, its visibility timeout is changed) and reported to the host as failed. That includes a message with no handler, unless it's [discarded](#discarding-them). A message that's dead-lettered is moved to the dead letter queue and reported as handled, so the host deletes it.

## The SQS redrive policy

The SQS transport still [provisions](/guide/provisioning) its queue with a redrive policy, which moves a message to the dead letter queue after `maxReceiveCount` receives, 15 by default. It's a backstop for [messages that never finish](#messages-that-never-finish), which the bus can't count on SQS, and for those whose handler [outlasts the visibility timeout](/transports/amazon-sqs#outlasted-timeout) on one instance after another. Those reach the dead letter queue without failure metadata. Keep `maxReceiveCount` above your policy's `maxAttempts`, or SQS dead-letters messages before the bus does.

## See also

- [Handling dead letters](/guide/dead-letters), when there's a message in one
- [Monitoring and scaling](/guide/scaling-and-monitoring#what-to-alert-on), to be told about dead letters
- [Middleware](/guide/middleware#logging-failures), to log failures, and to [audit handled messages](/guide/middleware#auditing-handled-messages)
- [`defaultRecoverability`](/api/bus-core/functions/defaultRecoverability), [`RecoverabilityPolicy`](/api/bus-core/type-aliases/RecoverabilityPolicy) and [`MessageFailure`](/api/bus-core/interfaces/MessageFailure) in the API reference
