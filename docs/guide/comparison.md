---
title: Comparison
description: How @node-ts/bus compares with a raw broker client, BullMQ, pg-boss, NestJS, Temporal, Inngest, DBOS and Moleculer, when each of them is the better choice, and what this library doesn't do.
outline: [2, 2]
---

# Comparison

`@node-ts/bus` passes messages between services over a broker or database you already run, and coordinates them with workflows. Several other projects solve problems next to that one. This page says what each is, when it's the better choice, and when this library is, and ends with [what this library doesn't do](#what-this-library-doesn-t-do) and [how it's maintained](#maintenance-and-support).

::: info Where the facts come from
Everything here about another project comes from its own documentation, read on **29 December 2026** and linked in its section. These projects change, so check their docs before you decide. If something is wrong or out of date, please [open an issue](https://github.com/node-ts/bus/issues).
:::

| If you mainly need                                                                    | Look at                                    |
| ------------------------------------------------------------------------------------- | ------------------------------------------ |
| Services that react to each other's events and commands, and processes that span them | `@node-ts/bus`                             |
| One queue, or full control over how the broker is used                                | [Its client library](#a-raw-broker-client) |
| Background jobs with priorities, rate limits and schedules                            | [BullMQ](#bullmq)                          |
| Background jobs that commit with your data in Postgres                                | [pg-boss](#pg-boss)                        |
| Messaging, an outbox or durable workflows inside a NestJS application                 | [NestJS](#nestjs)                          |
| Long processes written as code, with their full history, in several languages         | [Temporal](#temporal)                      |
| Durable functions with a dashboard, without running a queue                           | [Inngest](#inngest)                        |
| Long processes written as code, with only Postgres                                    | [DBOS](#dbos)                              |
| Services that call each other and wait for the answer                                 | [Moleculer](#moleculer)                    |

Two differences come up often:

- **Jobs or messages.** A job queue holds work for its workers. A message bus also publishes events, which the sender addresses to nobody and any service can subscribe to.
- **Steps or messages.** In Temporal, Inngest, DBOS and `@nestjs/workflows`, a workflow is a function whose steps are recorded, and it's run again from its records to carry on. Here, a [workflow](/guide/workflows) is a set of message handlers with saved state. The first reads like ordinary code. The second suits processes that react to events from several services, and has no code that must run the same way twice.

## A raw broker client

**What it is.** Your broker's own client, such as `amqplib` for RabbitMQ or the AWS SDK for SQS and SNS. This library uses them too, so what differs is how much you write around them.

Publishing a message and reading it back takes a few lines with either. What a service needs after that is yours to write:

| You need                            | With a broker client                                                                                                                                                                                                                                                     | With `@node-ts/bus`                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **Retries**                         | SQS, Service Bus and RabbitMQ's quorum queues can dead-letter a message after too many deliveries. Waiting longer after each failure differs by broker: a visibility timeout on SQS, and on RabbitMQ a delayed retry on 4.3's quorum queues, or queues you set up for it | A [backoff policy](/guide/recoverability), the same on every broker             |
| **To know why a message failed**    | The dead letter has the message, and at most a reason such as "delivered too often". The error is in your logs                                                                                                                                                           | The dead letter has the [error](/guide/dead-letters#why-it-failed)              |
| **Reconnecting**                    | `amqplib` reconnects if you turn it on, and calls your code to set up the channels and consumers again                                                                                                                                                                   | Done by the transport                                                           |
| **Shutting down cleanly**           | Stop consuming, wait for the handlers, acknowledge, close, in that order                                                                                                                                                                                                 | [`dispose()`](/getting-started/shutting-down)                                   |
| **Queues, topics and permissions**  | Your own scripts or infrastructure code                                                                                                                                                                                                                                  | [`bus provision`](/guide/provisioning), or your own infrastructure code         |
| **Typed messages**                  | Parse the body, and check or cast it                                                                                                                                                                                                                                     | Handlers typed by message, and [Dates and classes](/guide/serializers) restored |
| **Data and messages kept together** | An outbox table, something that sends from it, and a record of the messages handled                                                                                                                                                                                      | [`withOutbox()`](/guide/outbox)                                                 |
| **Processes of several steps**      | A state table, a way to find the right row, and locking for messages that arrive together                                                                                                                                                                                | [Workflows](/guide/workflows)                                                   |

**Choose the client when** you have one queue and a simple consumer, or need what a broker does that this library hides: priorities, streams, ordered or FIFO queues, or a routing layout of your own. There's less to learn, one dependency fewer, and nothing between you and the broker's documentation. It's also the better choice when most of the services on the broker don't use this library, since the bus expects its [own message format](/guide/messages/system-messages) and layout of queues.

**Choose `@node-ts/bus` when** you'd end up writing several of the rows above, or several services should do them in the same way.

Sources: [`amqplib` recovery](https://github.com/amqp-node/amqplib#readme), [RabbitMQ quorum queues](https://www.rabbitmq.com/docs/quorum-queues), [RabbitMQ dead lettering](https://www.rabbitmq.com/docs/dlx), [SQS dead letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html), [SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html).

## BullMQ

**What it is.** A job queue for Node.js and several other languages, which keeps its jobs in Redis or PostgreSQL. Workers take jobs from a queue and run them, at least once. A job can be retried, delayed, prioritised, rate limited or run on a schedule, and a flow makes a parent job wait for its children.

**Choose BullMQ when** your work is jobs: sending emails, resizing images, calling a slow API. Its priorities, rate limits and cron schedules have no equivalent here. It's also the better choice when workers in other languages share the queues.

**Choose `@node-ts/bus` when** services tell each other what happened, and each subscribes to the events it wants. It's also the better fit when you run RabbitMQ, Amazon SQS or Azure Service Bus, or need a process that keeps state as messages arrive.

Sources: [What is BullMQ](https://docs.bullmq.io/), [introduction](https://docs.bullmq.io/guide/introduction), [flows](https://docs.bullmq.io/guide/flows), [job schedulers](https://docs.bullmq.io/guide/job-schedulers), [PostgreSQL backend](https://docs.bullmq.io/guide/postgresql).

## pg-boss

**What it is.** A job queue for Node.js on PostgreSQL. A job can be created in your own database transaction, with adapters for Drizzle, Knex, Kysely and Prisma, and a transactional worker commits what its handler writes together with the job's completion. It has cron schedules, priorities, rate limiting, dead letter queues, dependencies between jobs, publish and subscribe, and a web dashboard.

**Choose pg-boss when** you have Postgres and want jobs that commit with your data. Its transactional workers do something this library's [Postgres transport](/transports/postgres#the-transactional-outbox) doesn't: that transport isn't part of the handler's transaction, so it needs the [outbox and inbox](/guide/outbox) for a similar result. Its schedules and dashboard have no equivalent here either.

**Choose `@node-ts/bus` when** services have databases of their own and need a broker between them, or may need one later: handlers and workflows stay the same when the transport changes. It also has workflows that keep state between messages.

Sources: [pg-boss](https://pgboss.io/), [transaction adapters](https://pgboss.io/api/adapters), [workers](https://pgboss.io/api/workers), [pub-sub](https://pgboss.io/api/pubsub), [dashboard](https://pgboss.io/dashboard).

## NestJS

NestJS is an application framework, and four of its packages overlap with this library. You can also use both: [`@node-ts/bus-nestjs`](/guide/nestjs) runs a bus in a Nest application.

**What they are.**

- **`@nestjs/microservices`** connects Nest applications over a transporter, such as TCP, Redis, NATS, RabbitMQ, Kafka or gRPC, with request-response and event messages.
- **`@nestjs/cqrs`** has command, query and event buses inside one process. Its sagas turn events into commands, and run in memory.
- **`@nestjs/outbox`** saves messages in the transaction that saves your data, in PostgreSQL or MySQL, and publishes them after it commits, with retries, dead letters and an inbox for consumers.
- **`@nestjs/workflows`** lets you write a long process as a single method. It saves each step's result in PostgreSQL or MySQL, so the process carries on after a restart. It has timers, signals, compensation and schedules, and no workflow server.

**Choose the Nest packages when** your services are all Nest applications and you want Nest's own conventions throughout. They're the better choice for request-response between services, for Kafka, NATS or gRPC, for an outbox that takes your ORM's transaction or runs on MySQL, and for a process that reads best as one method.

**Choose `@node-ts/bus` when** some services don't use Nest, or you use Amazon SQS or Azure Service Bus. Retries, dead letters, workflows and the outbox come as one library that works the same on every transport. Nest's RabbitMQ transporter doesn't use acknowledgements unless you turn them on. Another option then dead-letters a message whose handler fails unexpectedly, but retrying it is up to your code.

Sources: [microservices](https://docs.nestjs.com/microservices/basics), [RabbitMQ](https://docs.nestjs.com/microservices/rabbitmq) and its [tutorial](https://docs.nestjs.com/tutorials/microservices-rabbitmq), [CQRS](https://docs.nestjs.com/recipes/cqrs), [outbox](https://docs.nestjs.com/reliability/outbox), [durable workflows](https://docs.nestjs.com/reliability/workflows).

## Temporal

**What it is.** A platform for durable execution. You write workflows and activities as functions, and your workers run them. The Temporal Service, which you host with its database or use as Temporal Cloud, records every event of a workflow. After a crash, the workflow's code is run again against that history to get back to where it was, so it has to be deterministic. It has SDKs for several languages, schedules, and a web UI that shows each workflow's history.

**Choose Temporal when** long processes are the core of your system: many steps, branches and loops, running for months, that people need to look into while they run. Here, a workflow keeps its latest state and not the steps that led to it. Temporal is also the better choice when workflows and activities are written in different languages.

**Choose `@node-ts/bus` when** the main need is services that react to each other's messages, and processes are a handful of steps that wait for them. It's a library on your broker and database, with no service to host or subscribe to.

Sources: [Temporal](https://docs.temporal.io/), [workflows and replay](https://docs.temporal.io/workflows), [Temporal Service](https://docs.temporal.io/temporal-service), [self-hosting](https://docs.temporal.io/self-hosted-guide), [SDKs](https://docs.temporal.io/develop), [web UI](https://docs.temporal.io/web-ui), [schedules](https://docs.temporal.io/schedule).

## Inngest

**What it is.** A platform for durable functions, which start from an event, a schedule or a webhook. One event can start several functions, in different apps. The functions run on your own compute, usually behind an HTTP endpoint that Inngest calls. Inngest saves the result of each step, retries the ones that fail, and shows each run in a dashboard. It's hosted, and can be self-hosted. It has SDKs for TypeScript, Python and Go.

**Choose Inngest when** you deploy to serverless hosts, or don't want to run a queue at all. It's also the better choice when you need its flow control, such as throttling, debouncing and concurrency limits per customer, or want to look at runs and replay failed ones in bulk from a dashboard.

**Choose `@node-ts/bus` when** messages should stay on a broker you already run, without another server or hosted service between your services.

Sources: [Inngest](https://www.inngest.com/docs), [durable workflows](https://www.inngest.com/docs/durable-execution/durable-workflows), [serving functions](https://www.inngest.com/docs/learn/serving-inngest-functions), [fan-out](https://www.inngest.com/docs/durable-execution/guides-and-advanced/patterns/fan-out), [flow control](https://www.inngest.com/docs/durable-execution/flow-control), [bulk replay](https://www.inngest.com/docs/platform-and-operations/replay-runs-in-bulk), [self-hosting](https://www.inngest.com/docs/self-hosting).

## DBOS

**What it is.** A library for durable workflows on Postgres, for Python, TypeScript, Go, Java and Rust. Workflows and steps are functions, and each step's result is saved, so a workflow that's interrupted carries on from its last completed step. It has queues, cron schedules, messages to a workflow, and steps that commit their result with your own writes. There's no orchestration server. DBOS Conductor, a separate product, adds dashboards and recovers workflows across servers.

**Choose DBOS when** you want a process written as a function and only want to run Postgres. Its schedules have no equivalent here, and a step that writes to your database can commit with the workflow's progress. For one application with long processes and no broker, it asks for less than this library does.

**Choose `@node-ts/bus` when** the process spans services that each own their database and publish events for others, or when you want a broker between them.

Sources: [DBOS](https://docs.dbos.dev/), [architecture](https://docs.dbos.dev/architecture), [transactions](https://docs.dbos.dev/typescript/tutorials/transaction-tutorial), [communicating with workflows](https://docs.dbos.dev/typescript/tutorials/workflow-communication), [scheduling](https://docs.dbos.dev/typescript/tutorials/scheduled-workflows).

## Moleculer

**What it is.** A microservices framework for Node.js. Services call each other's actions and wait for the result, over a transporter such as NATS, Redis, Kafka or TCP. It has service discovery, load balancing, circuit breakers, caching, metrics and tracing. Its built-in events are fire-and-forget. A separate module, `@moleculer/channels`, sends durable messages with retries and dead letters, over Redis, RabbitMQ, NATS JetStream or Kafka. Another, [`@moleculer/workflows`](https://github.com/moleculerjs/workflows), adds durable workflows on Redis. Its README calls it a work in progress.

**Choose Moleculer when** services mostly ask each other questions and need the answer now. Calls, discovery, load balancing and circuit breakers have no equivalent here. It's also a framework for the whole service, where this is only its messaging.

**Choose `@node-ts/bus` when** most of what passes between services is work that mustn't be lost and doesn't need an answer straight away, and you want workflows with saved state and an outbox.

Sources: [What is Moleculer](https://moleculer.services/docs/0.15/), [actions](https://moleculer.services/docs/0.15/actions), [events](https://moleculer.services/docs/0.15/events), [fault tolerance](https://moleculer.services/docs/0.15/fault-tolerance), [`@moleculer/channels`](https://github.com/moleculerjs/moleculer-channels), [`@moleculer/workflows`](https://github.com/moleculerjs/workflows).

## What this library doesn't do

- **No dashboard.** There's no web page of messages, failures or workflows. Use your broker's tools for queues and [dead letters](/guide/dead-letters), and [OpenTelemetry](/guide/opentelemetry) for traces and metrics.
- **No history of a workflow.** Only its latest [state](/guide/workflows/state) is saved. You can't list the steps it took, or run them again.
- **No exactly-once delivery.** Messages are delivered at least once. With [`withOutbox()`](/guide/outbox#what-it-guarantees), a service skips copies of a message it has handled in the last 7 days, but calls to other systems can still happen twice.
- **No shared transaction with the transport.** Not even with Postgres for both ([#343](https://github.com/node-ts/bus/issues/343)). The outbox is how messages and data are kept together.
- **No recurring messages.** There's no cron schedule ([#385](https://github.com/node-ts/bus/issues/385)). A message can be [delayed](/guide/delayed-delivery), and its handler can schedule the next.
- **No cancelling a delayed message.** Its handler [checks whether it's still needed](/guide/workflows/timeouts#when-the-step-already-happened).
- **No waiting for a reply.** A handler can [reply](/guide/workflows/request-reply) and a workflow can handle the reply, but there's [no call that waits for one](/guide/workflows/request-reply#why-there-s-no-bus-request).
- **No ordering, priorities or rate limits.** Messages can be handled out of order. The only control is how many each process handles at once, with `withConcurrency()`.
- **No automatic compensation.** A workflow that needs to undo a step sends the command that undoes it.
- **No long tasks in handlers.** A handler has to finish within the time the transport allows. See [Long tasks](/guide/long-running-processes) for what to do instead.
- **Only Node.js.** It's written for TypeScript on Node.js 24 or later, with no version for other languages. A service in another language can still publish messages that a [custom handler](/guide/messages/system-messages) takes.

## Maintenance and support

Weigh this up before you depend on the library:

- **It's maintained in spare time.** Issues and pull requests may not get a response, and there's [no support](https://github.com/node-ts/bus/blob/master/CONTRIBUTING.md).
- **Only the latest release gets fixes**, security fixes included. Vulnerabilities are reported privately and handled on a best-effort basis, with no guaranteed response or fix time, as the [security policy](https://github.com/node-ts/bus/blob/master/SECURITY.md) says.
- **Breaking changes only ship in a major version**, from 2.0 on. Each comes with [upgrade steps](/upgrading/v2). [Versioning and support](https://github.com/node-ts/bus/blob/master/CONTRIBUTING.md#versioning-and-support) says what counts as one.
- **It needs Node.js 24 or later.** Raising that is a breaking change too.

## Trademarks

NServiceBus is a trademark of Particular Software. MassTransit and the other names mentioned belong to their respective owners. @node-ts/bus is not affiliated with or endorsed by any of them.

## See also

- [Concepts](/guide/concepts), for the ideas behind this library
- [Coming from NServiceBus or MassTransit](/guide/nservicebus-masstransit), for the .NET libraries closest to this one
- [Transports](/transports) and [Persistence](/persistence), for what it runs on
