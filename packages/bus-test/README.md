# @node-ts/bus-test

The conformance test suites for adapters of [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. Run them against your own transport or persistence, to check it sends, publishes, retries, dead-letters and restores messages and workflow state the way `@node-ts/bus-core` expects.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-test)](https://www.npmjs.com/package/@node-ts/bus-test)

**[Documentation](https://node-ts.github.io/bus/transports/custom)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-test/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

Add it as a dev dependency of your adapter package, next to `@node-ts/bus-core` (a peer dependency that your adapter already needs) and a test runner:

```sh
npm i -D @node-ts/bus-test @node-ts/bus-core jest
```

The package ships compiled JavaScript with type declarations, so it works with any jest setup (`ts-jest`, `babel-jest` or plain JS) without transforming `node_modules`. The suites call the test runner's `describe`, `beforeAll`, `afterAll`, `it` and `expect` globals, so run them with jest 29 or later, or a runner with jest-compatible globals.

## Usage

Call `transportTests()` inside a `describe()` block in your transport's integration test, with:

- **transport**: a fully configured transport, the subject under test
- **publishSystemMessage**: a callback that publishes a raw `TestSystemMessage` (exported by this package) to `systemMessageTopicIdentifier`, with a `systemMessage` attribute set to the value it's given
- **systemMessageTopicIdentifier**: an optional identifier of the topic the system message is published to. The suite subscribes to it with `withCustomHandler`
- **readAllFromDeadLetterQueue**: a callback that waits for a message to be dead-lettered, then reads and deletes every message on the dead letter queue and returns them as `{ message, attributes, failure }[]`, with `failure` read from the `bus-failure` header by `fromFailureHeader()`

<!-- <<< @/snippets/transports/my-transport.integration.ts#suite -->

```ts
import { FAILURE_HEADER, fromFailureHeader } from '@node-ts/bus-core'
import { TestSystemMessage, transportTests } from '@node-ts/bus-test'
import { brokerClient } from './broker-client.js'
import { MyTransport } from './my-transport.js'

jest.setTimeout(30_000)

describe('MyTransport', () => {
  const transport = new MyTransport(
    {
      queueName: 'bus-test',
      deadLetterQueueName: 'bus-test-dead-letter',
      connectionString: 'broker://localhost'
    },
    brokerClient
  )

  // The suite handles TestSystemMessage with withCustomHandler, subscribed to this topic
  const systemMessageTopic = 'bus-test-system'

  const publishSystemMessage = async (systemMessage: string) =>
    brokerClient.publish(
      systemMessageTopic,
      JSON.stringify(new TestSystemMessage()),
      { attributes: JSON.stringify({ systemMessage }) }
    )

  // Reads and removes every message on the dead letter queue, with why it failed
  const readAllFromDeadLetterQueue = async () => {
    const messages = await brokerClient.readAll('bus-test-dead-letter')
    return messages.map(raw => ({
      message: JSON.parse(raw.body),
      attributes: {
        correlationId: raw.headers.correlationId,
        messageId: raw.headers.messageId,
        sentAt: raw.headers.sentAt,
        attributes: JSON.parse(raw.headers.attributes ?? '{}'),
        stickyAttributes: JSON.parse(raw.headers.stickyAttributes ?? '{}')
      },
      failure: fromFailureHeader(raw.headers[FAILURE_HEADER])
    }))
  }

  transportTests(
    transport,
    publishSystemMessage,
    systemMessageTopic,
    readAllFromDeadLetterQueue,
    // Just within, and just over, the 32 KiB the broker accepts, with `{"large":""}`
    {
      accepted: [{ large: 'x'.repeat(32_756) }],
      refused: [{ large: 'x'.repeat(32_757) }]
    }
  )
})
```

The limits are optional. For each `accepted` one the suite checks that the message arrives, and for each `refused` one that the transport's `assertSendable()` throws `MessageNotSendable`, and nothing is sent. Replies are checked with the same ones. If the transport sends replies another way, with other limits, give them their own with `replies: { accepted, refused }`.

After the limits, you can say what the transport can't be tested for: `{ checksSubscriptions: false }` if its broker has no way to ask which topics a queue is subscribed to, as with AMQP, and `{ parsesMessages: false }` if it keeps message objects as they are. The suite otherwise checks that `initialize()` finds a missing subscription, and that a message that can't be parsed is dead-lettered the first time it's read.

The suite builds its own bus around the transport, provisions it with `bus.provision()`, then initializes it without provisioning, so your transport's `initialize()` checks what its `provision()` created. It disposes the bus when it's done. Create anything else the suite needs, such as the system message topic, before it runs, and remove what it creates afterwards. The other suites provision their buses the same way.

The suite checks that no log, at any level, holds the body, attributes, sticky attributes or return address of a message that failed.

The suite's bus decides when a message has failed too often, so your transport must keep returning messages for as long as the bus asks it to, and only dead-letter those passed to `fail()`.

Your transport has to implement `sendToAddress()`, which sends a message straight to the queue at a return address for [`ctx.reply()`](https://node-ts.github.io/bus/guide/workflows/request-reply), and carry the `replyTo` attribute with every message. The suite sends a message to the transport's own `returnAddress` (or `endpointName`) and checks it arrives without a subscription, and that a reply reaches the requester with the request's correlation id and sticky attributes.

The suite sends messages with Dates, class instances several levels deep, arrays, Maps, Sets, bigints, optional and null fields, and checks they arrive with their types restored and their attributes and sticky attributes intact. It passes its fixtures' generated message types to the buses it builds. Serialize and deserialize message bodies with `coreDependencies.messageSerializer`, rather than calling `JSON.stringify` and `JSON.parse` on them yourself.

### Other suites

- **`messageRoundTripTests(transport)`** runs only the round trip cases above, for a transport that can't run the full suite.
- **`transportCrashTests(createTransport, script, env, readAllFromDeadLetterQueue)`** checks a transport that reports `abandonedDeliveries` and implements `setAside()`. It runs a script that's killed inside its handler until the message is out of attempts, and checks that the message is dead-lettered while those that were being handled beside it aren't. The script calls `runCrashingService()` with your transport.
- **`deadLetterTests(createTransport, options)`** checks a transport that has `deadLetters`. Two services fail on one event, and each has to list, replay and remove only its own dead letters. Three that dead-letter an event the first time they get it each keep one. Replayed ones arrive with their attributes, nothing is lost or repeated by two operators at once, and nothing changes when the service's queue is gone. With `interruptedReplay`, a script that calls `runInterruptedReplay()` with your transport is killed part way, and may repeat one message for each kill, but never lose one. If your broker never says for certain that a queue is empty, so that every read is incomplete, set `isAlwaysIncomplete` instead, and test an interrupted replay yourself.
- **`transportLeaseTests(createTransport, leaseMs, script, env)`** checks a transport that implements `leaseMs` and `renewLease()`: that a handler that takes several leases runs once with a second bus on the queue, that its message is delivered again once `withMaxLeaseRenewal()` is reached, and that it's back within a lease of its process being killed. Give it a short lease, such as 2 seconds. The script calls `runCrashingService()` with your transport.
- **`persistenceConnectionTests(database, createPersistence, confidential)`** checks what `bus.health()` reports with a persistence that stores outgoing messages, whether or not it implements `connectionHealth()`. It runs the persistence through a proxy that it takes down and freezes, and checks that the health reports the outage, that it's over once the database is back, and that it never holds the texts in `confidential`, such as the user and password.
- **`workflowStateRoundTripTests(persistence)`** starts a workflow whose state has Dates and nested class instances, and checks the next handler reads the state back with its types restored, and that messages only find the state whose field has the same value and type. Saving state that was saved elsewhere since it was read must throw `WorkflowStateVersionConflict`, and no log may hold what's in the state. Run it from a persistence adapter's integration test with a persistence instance of its own, since the suite disposes it.
- **`scheduledMessageRoundTripTests(persistence)`** checks a persistence that stores messages sent with `deliverAfter` or `deliverAt`: how it stores, claims, leases and deletes them, and that several buses sharing it deliver each scheduled message once, when it's due, with its attributes, headers and types. Give it a persistence instance of its own, ideally on its own database or schema, since a running bus that shares the store could send the suite's messages.
- **`outboxTests(persistence)`** checks a persistence that supports `withOutbox()`: that a handler that fails leaves no workflow state or sent messages behind, that a retry doesn't repeat what other handlers sent, that a message the transport fails to send after the commit is still sent, that `bus.transaction()` only sends once it commits, and that a message stored with a lease isn't claimed until the lease ends. Give it a persistence instance of its own, on its own database or schema.
- **`inboxTests(persistence)`** checks the inbox of a persistence that supports `withOutbox()`: that a message delivered twice to an endpoint is handled once, that an event delivered to two endpoints is handled by both, that two copies handled at once are never both handled, that a message that failed leaves no record so its retry or a replay from the dead letter queue is handled, and that old records are removed. Give it a persistence instance of its own, on its own database or schema, since it removes every inbox record in it.
- **`workflowKeyTests(createPersistence)`** checks a persistence that implements `insertWorkflowState()`, for workflows that are [started by a key](https://node-ts.github.io/bus/guide/workflows/creating-a-workflow#one-instance-for-each-key): that one key never has two instances, however many messages start it at once on two buses, with and without `withOutbox()`, that a start that fails leaves the key free, that an update keeps the key, that a start doesn't wait long for a key that's held, what a completed instance does, and that no log or error holds a key. `createPersistence` is given the name of a store, and creates a persistence with connections of its own to it. The optional `holdIndexBuild` leaves an index unfinished, to check that `initialize()` refuses it.
- **`recurringMessageTests(createPersistence, script, env, heldForMs)`** checks a persistence that supports `withSchedule()`: that several instances send each time of a schedule once, what's sent after downtime or a change, and, with a script that calls `runScheduledService(persistence)`, that nothing is lost when a process is killed as it sends. `createPersistence` is given the name of a store, and creates a persistence with connections of its own to it.

<!-- <<< @/snippets/persistence/my-persistence.integration.ts#suite -->

```ts
import {
  inboxTests,
  outboxTests,
  scheduledMessageRoundTripTests,
  workflowKeyTests,
  workflowStateRoundTripTests
} from '@node-ts/bus-test'
import { documentStore } from './document-store.js'
import { MyPersistence } from './my-persistence.js'

jest.setTimeout(30_000)

describe('MyPersistence', () => {
  // Each suite disposes its persistence when it's done, so give each its own
  workflowStateRoundTripTests(new MyPersistence(documentStore))
  // Only if MyPersistence implements insertWorkflowState(), for workflows that are started by a key. It also has to
  // implement beginTransaction(), which the example doesn't, as the suite runs with withOutbox() too.
  workflowKeyTests(() => new MyPersistence(documentStore))
  // Only if MyPersistence stores outgoing messages, ideally on a database of its own
  scheduledMessageRoundTripTests(new MyPersistence(documentStore))
  // Only if MyPersistence implements beginTransaction(), for withOutbox()
  outboxTests(new MyPersistence(documentStore))
  inboxTests(new MyPersistence(documentStore))
})
```

## Learn more

- [Custom transports](https://node-ts.github.io/bus/transports/custom) and [custom persistence](https://node-ts.github.io/bus/persistence/custom), for implementing an adapter
- The tests of the [RabbitMQ](https://github.com/node-ts/bus/blob/master/packages/bus-rabbitmq/src/rabbitmq-transport.integration.ts) and [SQS](https://github.com/node-ts/bus/blob/master/packages/bus-sqs/src/sqs-transport.integration.ts) transports, and the [Postgres](https://github.com/node-ts/bus/blob/master/packages/bus-postgres/src/postgres-persistence.integration.ts) persistence, for complete examples
