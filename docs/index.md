---
layout: home
title: '@node-ts/bus'
titleTemplate: A service bus for Node.js and TypeScript
description: 'A TypeScript service bus for Node.js: reliable events, sagas and a transactional outbox on RabbitMQ, SQS, Azure Service Bus, Google Cloud Pub/Sub, Redis, NATS, Postgres, MySQL or MongoDB.'

hero:
  name: '@node-ts/bus'
  text: Reliable events and sagas between TypeScript services
  tagline: On the broker and database you already run. Failed messages are retried, long processes pick up where they left off, and your handlers stay plain functions.
  image:
    src: /logo.svg
    alt: ''
  actions:
    - theme: brand
      text: Get started
      link: /getting-started/installation
    - theme: alt
      text: Why messaging?
      link: '#why-messaging'
    - theme: alt
      text: Comparison
      link: /guide/comparison
    - theme: alt
      text: GitHub
      link: https://github.com/node-ts/bus

features:
  - title: Handlers are plain functions
    details: Declare a handler with handlerFor and send or publish through its context. Test it by calling it, with no bus or mocking framework.
    link: /getting-started/handling-messages
    linkText: Handling messages
  - title: Sagas that survive restarts
    details: Coordinate long processes, and time out the steps that never happen. State is saved in your database after each step, so any instance can carry on.
    link: /guide/workflows
    linkText: Workflows
  - title: Retries and dead letters
    details: A failed message goes back on the queue after a backoff, and to a dead letter queue with why it failed once it's out of attempts.
    link: /guide/dead-letters
    linkText: Handling dead letters
  - title: Transactional outbox
    details: With withOutbox(), your data, the saga's state and the messages a handler sends are saved in one transaction in Postgres, MySQL or a MongoDB replica set, or not at all.
    link: /guide/outbox
    linkText: Transactional outbox
  - title: Delayed messages
    details: Send a message now to arrive in minutes or months, on any broker. It's kept in your database until it's due.
    link: /guide/delayed-delivery
    linkText: Delayed delivery
  - title: If it compiles, it works
    details: Message names, workflow handlers, state fields and attributes are type checked. A Date or class in a message that JSON would lose is an error, until generated message types restore it.
    link: /guide/serializers
    linkText: Dates and classes in messages
---

<div class="home-section">

## A saga in one file

This saga, or [workflow](/guide/workflows), ships an order once it's paid for, or cancels it if it isn't paid for in time. Save it as `order.mts`, run `npm i @node-ts/bus-core @node-ts/bus-messages`, and start it with `node order.mts`. It runs in memory, so there's nothing else to set up. It ships `order-1`, and cancels `order-2` after 5 seconds. It first warns that the timeouts are only in memory, and it keeps running, as a service does, until you press Ctrl+C.

<<< @/snippets/order-saga.ts

For a service on a message broker, such as RabbitMQ or Amazon SQS, and a database, run [`npm create @node-ts/bus-app`](/getting-started/create-app). To build a system of three services step by step, follow the [tutorial](/tutorial).

</div>

<div class="home-section">

## A message, a handler and a workflow

Messages are declared by their name and the type of their fields. Handlers get the message, its attributes and a context to send and publish through. Workflows react to messages over time and keep their state in a database.

::: code-group

<<< @/snippets/messages/reserve-room.ts [Messages]

<<< @/snippets/handlers/reserve-room-handler.ts [Handler]

<<< @/snippets/handling-messages.ts [Send]

<<< @/snippets/workflows/fulfilment-workflow.ts [Workflow]

:::

</div>

<div class="home-section">

## Run it on your infrastructure

Write messages and handlers once, and pick a transport for the queues and a persistence for workflow state. The in-memory defaults need nothing to run, for development and tests.

<FeatureGrid>
  <Card title="RabbitMQ" tag="@node-ts/bus-rabbitmq" link="/transports/rabbitmq">Exchanges and queues declared for you, with retry queues that follow your recoverability policy.</Card>
  <Card title="Amazon SQS" tag="@node-ts/bus-sqs" link="/transports/amazon-sqs">SNS topics fanned out to SQS queues, created and subscribed for you, or managed by your own infrastructure code.</Card>
  <Card title="Azure Service Bus" tag="@node-ts/bus-azure-service-bus" link="/transports/azure-service-bus">A topic per message, forwarded into each service's queue, with scheduled retries and native dead-lettering.</Card>
  <Card title="Google Cloud Pub/Sub" tag="@node-ts/bus-google-pubsub" link="/transports/google-pubsub">A topic per message with a subscription for each service, with retries and dead letters built on top.</Card>
  <Card title="Redis" tag="@node-ts/bus-redis" link="/transports/redis">A Redis Stream for each service's queue, on Redis or Valkey, with retries and dead letters built on top.</Card>
  <Card title="NATS" tag="@node-ts/bus-nats" link="/transports/nats">Durable streams and consumers on NATS JetStream, on one server or a cluster.</Card>
  <Card title="AWS Lambda (SQS)" tag="@node-ts/bus-sqs-lambda" link="/transports/sqs-lambda">Handle SQS batches in AWS Lambda, with partial batch failures.</Card>
  <Card title="Postgres as a queue" tag="@node-ts/bus-postgres" link="/transports/postgres">Queues in the Postgres database you already have, with no broker to run.</Card>
  <Card title="Postgres" tag="@node-ts/bus-postgres" link="/persistence/postgres">Workflow state and the outbox in your database.</Card>
  <Card title="MySQL and MariaDB" tag="@node-ts/bus-mysql" link="/persistence/mysql">Workflow state in a table per workflow, and the outbox in the same transaction as your data.</Card>
  <Card title="MongoDB" tag="@node-ts/bus-mongodb" link="/persistence/mongodb">Workflow state in a collection per workflow, and the outbox on a replica set.</Card>
  <Card title="Your own" link="/transports/custom">Implement the Transport or Persistence interface, and check it with the bus-test conformance suite.</Card>
</FeatureGrid>

</div>

<div class="home-section">

## Why messaging?

Message-based systems are known for reliability, resilience and throughput. They scale out easily, survive outages without losing data, and recover once the outage is over. **@node-ts/bus** is a service bus, or message bus, that runs inside your Node.js services. It sets up the transport, routes messages to handlers, propagates attributes and retries failures, so more of your code is about your application.

<FeatureGrid>
  <Card title="Resilience">When part of a system is down, its messages wait in the queue or are retried, rather than requests failing. Messages that still fail go to a dead letter queue, where they can be replayed once the problem is fixed.</Card>
  <Card title="Scalability">Services pull work when they're ready for it, so they aren't overloaded. Scale on the number of messages waiting or the age of the oldest one, which measure load more accurately than CPU or response times.</Card>
  <Card title="Loose coupling">Services publish events about what happened and subscribe to the events they care about, without calling each other directly.</Card>
</FeatureGrid>

</div>
