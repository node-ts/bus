---
title: Custom transports
description: Adapt another message broker by implementing the Transport interface, and check it with the @node-ts/bus-test conformance suite.
---

# Custom transports

To use a message broker that doesn't have a transport yet, write an adapter that implements the `Transport` interface from `@node-ts/bus-core`, and run the `@node-ts/bus-test` conformance suite against it. This page walks through both.

## Implementing Transport

A transport sends commands, publishes events, and reads, deletes, returns and fails messages on the service queue. These methods are optional, and called during the bus' lifecycle, with only what a transport needs to know about its bus:

- `connect(options)` at `initialize()`, to connect to the broker. `options.concurrency` is the number of messages the bus handles at once. If it rejects, it must leave no connection open, and it's called again when the application tries again.
- `initialize({ handledMessageNames, topicIdentifiers, isHandled, sendOnly, verifyResources, autoProvision })` next. It creates nothing: when `verifyResources` is set, it checks that what `provision()` creates exists, and throws `ResourcesNotProvisioned` naming anything that's missing. Only when `autoProvision` is set may the transport create what it finds it needs later, such as the topic of a message that wasn't provisioned.
- `provision({ handledMessageNames, topicIdentifiers, messageNames, sendOnly, sendsAnyMessage, dryRun })`, to create the service queue, a topic for each of `messageNames` (every message the bus handles, has message types for or lists with `withSentMessages()`), and the service queue's subscriptions to the topics of `handledMessageNames` and to `topicIdentifiers`. Those are the topics passed to `withCustomHandler()`, which something else manages, so don't create them. It's run by [`bus provision`](/guide/provisioning) at deploy time, after `connect()` unless it's a dry run, or at `initialize()` with `withAutoProvision()`, and must be idempotent. It returns a `ProvisioningPlan` of what it provisions and, optionally, the permissions it needs at runtime, which allow publishing to any topic when `sendsAnyMessage` is set, as for a scheduler.
- `prune({ handledMessageNames, topicIdentifiers, messageNames, apply, only, keep, allowMissing })`, to find the subscriptions of the service queue to topics the bus no longer handles and, with `apply`, remove them. It's run by [`bus prune`](/guide/pruning) after `connect()`, and returns a `PruningPlan` of what it found (`resources`), `removed` and couldn't remove (`failed`). With `only`, report and remove only what's both in it and still found, matched on what identifies it on the broker, and return the rest of `only` in `notFound`. Try every removal even when one fails. List first, and throw `PruneResourcesMissing` before removing anything when a subscription to a topic in `keep` isn't there or, unless `allowMissing` is set, one the bus needs isn't there or can't be checked. Leave the subscriptions to the topics in `keep`. Only consider what's attached to the transport's own queue and shaped like what `provision()` makes, and never delete a topic or queue.
- `start()` and `stop()`, when the bus starts and stops reading. The messages being handled finish after `stop()`, so they can still be settled, and can still send, until `dispose()`.
- `dispose({ signal })`, when the bus is disposed, to close what the transport opened. `signal` is aborted once the bus' [time to close](/getting-started/shutting-down#what-dispose-waits-for) is up, which can be before it's called and while other methods are still waiting for the broker. Destroy the connections then, so those calls reject. `closeOrDestroy()` from `@node-ts/bus-core` does either. The bus waits for `dispose()`, so [its deadline](/getting-started/shutting-down#giving-it-a-deadline) is only kept if this returns soon after the signal. It's also called when the bus never started, and again if the bus is disposed twice, which must do nothing. Reject a send that comes later and needs a closed connection, rather than opening another.

The bus calls these one at a time, except for `dispose()` once its signal is aborted.

It also has a readonly `endpointName`: the name of the endpoint the bus runs as, which is the name of the queue it receives from. It identifies the service, so it should be the same on every instance and across restarts. The SQS and RabbitMQ transports use their `queueName`, and `InMemoryQueue` uses its `endpointName` option, `in-memory` by default.

Set `hasMessageTopics` to `true` if each message goes through a topic or exchange of its own, which must exist before it's sent. `bus provision` then warns when a bus hasn't said which messages it sends. When a topic turns out to be missing as a message is sent, throw `ResourcesNotProvisioned` with the message's `$name` as its third argument, so that the error says how to fix it. Implement `findMissingMessageTopics(messageNames)`, which returns the topics that don't exist and throws an error of your own when the service isn't allowed to check one, to support [`withResourceVerification({ sentMessages: true })`](/guide/provisioning#checking-the-messages-a-bus-sends); without it, a bus with that option fails to start with `MessageTopicVerificationNotSupported`. When `provision()` is given `verifyMessageTopics`, include what the check needs in the runtime permissions. `messageTopicTests()` from `@node-ts/bus-test` checks all of this.

`prepare(coreDependencies)` is called by `build()`. It's given two things to keep: the bus' `messageSerializer`, to write and read message bodies so their Dates and classes are restored, and its `loggerFactory`. Log errors with `serializeError()` from `@node-ts/bus-core`, which never throws, so logging one can't stop a message from being settled. Never log a message's body, attributes or return address, or the broker's raw message, at any level: log its name and `messageId`. An error that quotes them is logged too, such as the `SyntaxError` of `JSON.parse`, so replace it.

This skeleton adapts an imaginary broker client:

<<< @/snippets/transports/my-transport.ts

A few rules the bus relies on:

- `readNextMessage()` returns `undefined` when there's nothing to read, rather than throwing. The bus calls it from as many loops at once as its concurrency, so each call must return a different message.
- `readNextMessage()` moves a message it can't parse to the dead letter queue, with a failure from `createMessageFailure()`, since it would fail the same way every time it's delivered. It also gives that failure, and the promise of the move, to the `reportUnreadableMessage?.()` that `initialize()` is given, so that [wide events](/guide/wide-events) report the message. An older bus-core doesn't have it, hence the `?.`.
- `readNextMessage()` sets `failedAttempts` to how many times handling the message has failed before, `0` on its first delivery. Count it from the broker's delivery count, or a header the transport writes when it returns a message.
- `readNextMessage()` can set `abandonedDeliveries` to how many deliveries in a row, before this one, ended without the message being settled, such as because the process stopped. The bus then dead-letters [a message that never finishes](/guide/recoverability#messages-that-never-finish). `failedAttempts` must leave those out, and returning a message must set `abandonedDeliveries` back to 0. Leave it out if the broker can't tell the two apart, and set a limit on deliveries in the broker instead.
- Implement `setAside(message, delay)` with `abandonedDeliveries`. It puts a message back for `delay` milliseconds with both counts as they were. The bus calls it so that a message on its last attempt doesn't take others down with it, for a message that waits for [a workflow's key](/guide/workflows/creating-a-workflow#while-another-message-holds-the-key), and at shutdown.
- `readNextMessage()` returns a new `TransportMessage` object for each delivery, including each retry of a message it returned, even when it keeps the message itself in memory. The bus freezes it while it's handled, and [container adapters](/guide/dependency-injection#a-scope-per-message) scope what they resolve to it.
- If the broker only hides a message for a while, set `leaseMs` to how long, and implement `renewLease(message)` to hide it for that long again, from now. The bus calls it every third of `leaseMs` while [the message is handled](/guide/long-running-processes#how-long-a-handler-can-take). Without them, a handler that's slower than that has its message delivered again.
  - Return `true` if the message is held, and `false` only when it certainly isn't any more, such as because another receiver has it. Throw if you can't tell, and the bus tries again.
  - The bus doesn't wait for it before it settles the message, so a renewal that arrives late must change nothing. Check a receipt that settling the message removes, as the Postgres and Redis transports do, or have `returnMessage()` wait for it, as the SQS transport does.
  - It isn't a delivery or a failure, so leave both counts as they are.
- `connectionHealth()` is optional, and says what the transport knows of its connection, for [`bus.health()`](/guide/health-checks). Work it out from what the client already told the transport: it mustn't ask the broker, wait or throw.
  - Return `down`, with when that began as `since`, from when the connection is lost or a request is overdue until the broker answers again. Don't move `since` on while it reconnects: the bus is only unhealthy once it's 5 seconds ago.
  - Return `down` from `start()` too, until the broker has first answered a read or accepted the consumer. The bus isn't ready before that.
  - Return `failed` only if the transport has given up and only a new process helps, since that fails liveness probes.
  - Return a `reason` of your own, never an error's text, which can hold a host or user. `code` can be the error's `code`.
  - Return `answeredAt`, the time of the last answer, if it's known.
  - Without this method, the bus only goes by the reads that fail, and doesn't notice a broker that stops answering.
- `returnMessage(message, delay)` makes the message available again after `delay` milliseconds, with one more failed attempt. The bus' [recoverability policy](/guide/recoverability) decides the delay and when a message is out of attempts, so the transport never dead-letters a returned message itself. If the broker would refuse the retry however often it's tried, such as when a copy of the message would have too many headers, leave the message as it is and throw `MessageNotSendable`: the bus then calls `fail()` with the error of the handler.
- `fail(message, failure)` moves a message to the dead letter queue and removes it from the service queue, keeping its attributes and headers. Write `failure` on the copy as a `bus-failure` header with `toFailureHeader()`, and reserve that name. The bus calls `fail()` instead of `deleteMessage()`, not before it. The header makes the message larger, and `fail()` must still take every message, including one `returnMessage()` refused. If the copy would be too large, shorten the failure, such as by leaving out the error's stack, then leave out headers a replay doesn't need, but never refuse it for what it holds.
- With `leaseMs`, `returnMessage()` and `fail()` can be called once the message's lease has ended, such as after a handler that blocked the event loop. **Don't change or copy a message the transport no longer holds, and let the next delivery decide.** Another receiver may have it, so each would add a dead letter, or a retry of a message that was handled. Throw from `fail()` if the message still has to be dead-lettered, so that the bus reports it as `settlement-failed`, or return if another receiver certainly has it. Only copy it anyway if nothing else would ever stop its deliveries.
- Deliver every message on the queue to the bus, including those it has no handler for. The bus returns and then dead-letters them, so an instance that has the handler can take them during a [rolling deployment](/guide/recoverability#messages-with-no-handler). Only a transport that no other instance can read from, like `InMemoryQueue`, may drop them, by asking the `isHandled(message)` that `initialize()` gets.
- The bus settles each message once: it calls exactly one of `deleteMessage()`, `returnMessage()`, `fail()` or `setAside()`.
- Every attribute is carried with the message, including the [`messageId` and `sentAt`](/guide/message-attributes/message-id) and the return address (`replyTo`) the bus stamps on it, and stays the same when it's retried and when it's dead-lettered. Set `TransportMessage.id` to the broker's own id for the delivery when it has one, since that's what the broker needs to settle it and it may change when a message is copied. A broker with no id of its own can use the bus' `messageId`, as the RabbitMQ transport does.
- `deadLetters` is optional, and lets [`bus failed`](/guide/dead-letters) and `bus.listDeadLetters()` work. The bus decides whose a dead letter is, which to list, and which to change. The transport only reads them and carries it out:
  - `read()` yields every dead letter that's in the queue when it begins, those of other services too, each with what the broker knows of where it came from. It must end while more keep arriving. When the bus stops reading, whether it's done or something failed, put back what's left in a `finally`, and throw if the broker doesn't answer. Call `onIncomplete()` when some may be hidden from it, or the bus says that a message someone else holds is gone.
  - `replay()` puts a copy in the transport's own queue, without `bus-failure` and any count of attempts, and **removes the dead letter only once the broker has the copy**. A crash can then repeat one message, but never lose it. Return `false` if it's gone already, and throw `EndpointNotFound` if the queue is.
  - A sender can write anything in a header, so check the type of each. One odd message must never stop the bus from reading the others.
  - They're called after `connect()`, without `initialize()` or `start()`.
- `send()` and `publish()` get the native `headers` that [outgoing middleware](/guide/middleware#transport-headers) set in their third argument. Write them as the broker's own headers.
- Implement `assertSendable({ message, attributes, headers, destination })` to refuse a message that can never be sent. The bus calls it for every message, after the outgoing middleware and before anything is buffered, stored or sent, so nothing goes out. The caller's `send()` or `publish()` rejects with the error, or [in a handler](/guide/message-attributes#attributes-the-broker-refuses), the message being handled fails with it. `destination` is only set for a reply. It's synchronous, and runs for each send, so keep it quick and don't call the broker. The simplest way is to build the headers in one function that throws, and call it here and in every send. If there's nothing your broker refuses, leave it empty.
  - Throw `TransportHeaderReserved` for a header name the transport uses itself.
  - Throw `MessageNotSendable` for a message the broker would refuse however often it's sent, such as one with an attribute whose name or size it doesn't allow. Name the attribute in the error, but not its value. Attributes can come from whoever sent the message being handled, so without this check a request could have a service store messages it can never send.
  - Don't refuse a message the broker might accept, such as when a limit depends on the broker's settings. When the broker refuses one for good, throw `MessageNotSendable` from `send()`, `publish()` or `sendToAddress()`. If the message was stored, the bus then keeps it and tries it again later, without holding back the others. Any other error can pause sending until the broker answers.
- `send()`, `publish()` and `sendToAddress()` resolve only once the broker has the message, since the bus then forgets it, and deletes it from the [outbox](/guide/outbox) if it was stored there. They reject if the broker refuses it.
- When `timeoutMs` is set in the third argument of `send()` or `publish()`, or the fourth of `sendToAddress()`, the bus has stored the message, and sends it again later if this send fails or takes longer than that. A transport that holds messages back, such as while it reconnects, must reject within `timeoutMs` milliseconds and not send the message after that, or it's sent twice. When `timeoutMs` isn't set, nothing else will send the message, so wait for as long as it takes. That includes after `stop()`: don't reject a send without `timeoutMs` that could still be sent.
- `sendToAddress(address, message, attributes, sendOptions)` sends a message straight to the queue at a return address, bypassing the topics `send()` and `publish()` route by, so no other queue receives it. It's how [`ctx.reply()`](/guide/workflows/request-reply) answers a request at its return address, the `replyTo` attribute. Write the message as `send()` does, so the receiving transport reads it like any other, and throw `EndpointNotFound` when the broker says there's no queue at the address.
- `resolveReturnAddress(address)` is optional. It checks the return address of a message being replied to, which its sender chose, and returns the address to reply to. `ctx.reply()` calls it before the reply is buffered or stored, so throw `ReturnAddressInvalid` there for an address the transport doesn't send to. In a handler, that fails the message being handled, and `ctx.reply()` doesn't reject. Implement it when an address could reach something other than a queue, such as a URL, and make the same check in `sendToAddress()`, which also sends replies stored by the [outbox](/guide/outbox). Leave the address out of the error, since it could contain credentials.
- The bus stamps the transport's optional `returnAddress` on every message it sends as `replyTo`, or its `endpointName` without one. Return a fuller address when a queue name isn't enough for another service to reach the queue, as the SQS transport does with the queue's URL.
- Each transport instance is one queue and one connection. `build()` throws `TransportAlreadyInUse` if two buses are given the same instance.

Pass the transport to the bus configuration:

<<< @/snippets/custom-adapters.ts#transport

## Testing with the conformance suite

`@node-ts/bus-test` runs the same tests against every transport, to check that it sends, publishes, retries and dead-letters messages the way the bus expects, and that messages keep their types, attributes and sticky attributes on a round trip. It checks that `failedAttempts` counts up on each delivery, that a message is dead-lettered once its policy's attempts are used up, that one failing with an unrecoverable error is dead-lettered on its first failure, that a message with no handler is retried and then dead-lettered, and that every dead-lettered message has its `bus-failure` metadata. It checks that a message that can't be parsed is dead-lettered the first time it's read, that a longer retry delay is waited for, that `initialize()` finds a missing topic or subscription, including after a dry run, and that the bus can be disposed twice. It also checks that a reply sent with `ctx.reply()` reaches the queue at the request's return address without a subscription, with the request's correlation id and sticky attributes.

::: code-group

```sh [npm]
npm i -D @node-ts/bus-test jest
```

```sh [pnpm]
pnpm add -D @node-ts/bus-test jest
```

```sh [yarn]
yarn add -D @node-ts/bus-test jest
```

:::

Call `transportTests()` inside a `describe()` in your transport's integration test, with:

- the transport to test, fully configured.
- `publishSystemMessage`, which publishes a raw `TestSystemMessage` to the system message topic, with a `systemMessage` attribute set to the value it's given.
- the topic identifier of the system message, which the suite subscribes to with `withCustomHandler`.
- `readAllFromDeadLetterQueue`, which waits for a message to be dead-lettered, then reads, deletes and returns every message on the dead letter queue, with the failure metadata from each one's `bus-failure` header read by `fromFailureHeader()`.
- optionally, `attributeLimits`, when the broker limits attributes: lists of `accepted` and `refused` sticky attributes, with values just within and just over each limit. The suite sends messages with each, and checks that the accepted ones arrive, and that `assertSendable()` throws `MessageNotSendable` for the others. It does the same with replies. Give `replies` its own `accepted` and `refused` if the transport sends those another way, with other limits.
- optionally, what the transport can't be tested for: `{ checksSubscriptions: false }` if the broker has no way to ask which topics a queue is subscribed to, as with AMQP, and `{ parsesMessages: false }` if it keeps message objects as they are, like `InMemoryQueue`. Set `reportsUnreadableMessages: true` to test that it calls `reportUnreadableMessage()`.

<<< @/snippets/transports/my-transport.integration.ts#suite

The suite builds its own bus around the transport, provisions it with `bus.provision()`, then initializes it without provisioning, so `initialize()` checks what `provision()` created. It disposes the bus when it's done. Create anything the suite needs that the transport doesn't provision, such as the system message topic, before it runs, and remove what it creates afterwards. It can't tell whether a dry run creates something other than a topic or subscription, so test that yourself. It uses jest's globals, so run it with jest 29 or later, or a runner with jest-compatible globals.

`transportConnectionTests()` checks what happens when the broker can't be reached or stops answering. It runs the transport through a proxy, which it takes down and freezes, so give it the broker's address and a function that makes a transport for the address it's passed. It checks that the bus can connect again after a failure, that it can be stopped and started, that `connectionHealth()`, if the transport has it, reports the outage and that it's over, that `dispose()` closes every connection whatever the transport is waiting for, and that a message that couldn't be settled is delivered again:

<<< @/snippets/transports/my-transport-connection.integration.ts#suite

Pass `{ keepsConnecting: true }` as the third argument if `connect()` keeps trying to reach the broker instead of rejecting, and `noticesFrozenBroker: true` if `connectionHealth()` reports within a minute that the broker stopped answering, to check that too. If your client leaves a connection to a broker that stopped answering open, on a socket that doesn't keep the process running, pass `leavesFrozenConnections: true` and test that a process ends. With `confidential: ['user', 'password']`, it also checks that these are never shown.

`deadLetterTests()` is for a transport with `deadLetters`. It has two services fail on one event, and checks that each lists, replays and removes only its own, that nothing is lost when a process is killed part way, and that nothing changes when the service's queue is gone. See how the [Postgres transport](https://github.com/node-ts/bus/blob/master/packages/bus-postgres/src/postgres-dead-letters.integration.ts) runs it.

`transportCrashTests()` is for a transport that reports `abandonedDeliveries`. It kills a process inside its handler until the message is out of attempts, and checks that the message is dead-lettered while those that were being handled beside it aren't.

`transportLeaseTests()` is for a transport with `renewLease()`. It checks, with a second bus on the queue, that a handler that takes several leases runs once, that its message is delivered again once the maximum is reached, and that it's back within a lease of its process being killed. It also checks that a handler that outlasts its lease and then fails, once its message was delivered again, neither adds a second dead letter nor retries the message. Pass `{ listsDeadLetters: false }` as the last argument if the transport has no `deadLetters` to count them with. The suite then shows that check as skipped, so test it yourself.

`messageRoundTripTests(transport)` runs only the round trip tests, for a transport that can't run the full suite. For complete examples, see the [Postgres](https://github.com/node-ts/bus/blob/master/packages/bus-postgres/src/postgres-transport.ts) transport, the simplest one, and the tests of the [Postgres](https://github.com/node-ts/bus/blob/master/packages/bus-postgres/src/postgres-transport.integration.ts) and [SQS](https://github.com/node-ts/bus/blob/master/packages/bus-sqs/src/sqs-transport.integration.ts) transports.

::: tip Contributing a transport
To contribute your transport to **@node-ts/bus**, add it as `packages/bus-<broker>` in [the repository](https://github.com/node-ts/bus) and open a pull request. [CONTRIBUTING.md](https://github.com/node-ts/bus/blob/master/CONTRIBUTING.md) covers the conventions it follows.
:::

## Custom receivers

A host that reads the queue itself, as AWS Lambda does, passes messages to the bus through a [`Receiver`](/api/bus-core/interfaces/Receiver) instead of having the bus poll the transport. [`BusSqsLambdaReceiver`](/transports/sqs-lambda) is one. For another host, implement its methods, pass it to `withReceiver()`, and call `bus.receive()` with what the host gives you, after `initialize()`. Don't call `start()`.

- `receive(received, serializer)` turns it into one or more transport messages. Set their `raw` to what the bus' transport puts there, since the bus still retries and dead-letters them through that transport. To fail only a message that can't be read, return it with a `readError` rather than throwing.
- `toReceiveResult(failures, batch)`, optionally, returns what `bus.receive()` resolves with, such as a list of the messages for the host to deliver again. Without it, `bus.receive()` rejects as soon as one message fails.

The bus doesn't delete the messages that succeed, since the host does. If the host is about to deliver the whole batch again, delete them first with `batch.deleteMessages(batch.handled)`.

## See also

- [Custom persistence](/persistence/custom)
- [`Transport`](/api/bus-core/interfaces/Transport), [`transportTests`](/api/bus-test/functions/transportTests), [`transportConnectionTests`](/api/bus-test/functions/transportConnectionTests) and [`messageTopicTests`](/api/bus-test/functions/messageTopicTests) in the API reference
