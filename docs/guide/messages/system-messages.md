---
title: Messages from other systems
description: Handle messages from other systems, such as S3 notifications, that don't follow the bus' message conventions.
---

# Messages from other systems

A service can also handle messages that no bus sent: an S3 notification that an object was created, a receipt from a support mailbox, or an alert that a server is low on disk space. Register a handler for them with `withCustomHandler()`, and a function that recognises them. This page covers subscribing to and handling them.

These messages don't follow the bus' conventions, such as having a `$name`. They're received as they are, and the function you provide, a resolver, decides which handler they go to.

::: tip
Have the handler of such a message publish an event of your own, as below. The rest of your application then handles your event, and doesn't depend on the other system's format.
:::

## Declaring the message {#declaring-a-system-message}

Describe the message with an interface or class. If the other system doesn't publish a type for its messages, write one:

<<< @/snippets/system-messages.ts#s3-event

## Handling the message {#handling-a-system-message}

Register the handler with `withCustomHandler()`. Its second argument has:

- `resolveWith`, which is called with every message read from the queue and returns whether this handler handles it. Messages could be anything, so check their shape.
- `topicIdentifier`, optionally, the topic the other system publishes to. The transport subscribes the service queue to it: for Amazon SQS it's an SNS topic ARN, and for RabbitMQ an exchange name. Without it, subscribe the queue yourself. On Amazon SQS, messages have to come through a topic: one sent [straight to the queue](/transports/amazon-sqs#messages-that-can-t-be-read) can't be read.

<<< @/snippets/system-messages.ts#custom-handler

Messages handled this way aren't in the bus' [message types](/guide/serializers), so they arrive as JSON. The compiler checks the fields you declare for them, as it does for other handlers: declare a time as a string, not a `Date`.

## Messages no resolver matches

Other systems can send messages you didn't expect. S3, for example, sends a test event when you set up its notifications. A message that no resolver or handler takes is [retried, then moved to the dead letter queue](/guide/recoverability#messages-with-no-handler). To delete the ones you know you don't need, match them by their shape, since they have no `$name`:

<<< @/snippets/system-messages.ts#discard

## See also

- [Events](/guide/messages/events)
- [Long tasks](/guide/long-running-processes), which can use messages from a task scheduler
- [`CustomResolver`](/api/bus-core/interfaces/CustomResolver) in the API reference
