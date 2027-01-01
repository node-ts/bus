# @node-ts/bus

> A service bus, or message bus, for Node.js and TypeScript: reliable events, sagas and a transactional outbox between services, on the broker and database you already run.

It's a library that runs inside your services, so there's no server to operate. Handlers are plain functions. Failed messages are retried, then dead-lettered. Workflows, also called sagas or process managers, keep their state in a database between steps. It runs on RabbitMQ, Amazon SQS, Azure Service Bus, Google Cloud Pub/Sub, Redis, Valkey, NATS or Postgres, and stores state in Postgres, MySQL, MariaDB or MongoDB.

## When to choose it

- Services react to each other's events and commands, and messages must survive a crash or an outage.
- A process spans several services or days, and has to time out the steps that never happen.
- Data and the messages about it have to be saved together, with a transactional outbox.

## When to choose something else

- For background jobs with priorities, rate limits or schedules that users create, use a job queue such as BullMQ or pg-boss.
- For workflows written as one function whose steps are recorded and replayed, use Temporal, Inngest or DBOS.
- For calls that wait for an answer, use HTTP or an RPC framework. The bus has no call that waits for a reply.
- For messages that must be handled in order, or exactly once, use something else. Delivery is at least once, in any order.
- It has no Kafka transport yet.
- It needs Node.js 24 or later, and has no version for other languages.

Domain-driven design has a small package of its own, `@node-ts/ddd`, which saves aggregates safely in the transactions of any ORM or driver. It doesn't need the bus, and the bus doesn't need it. Together, they also publish an aggregate's events in the transaction that saves it.

More in [Comparison](https://node-ts.github.io/bus/guide/comparison.md).

## Install it

To add it to an application. No package is called just `@node-ts/bus`:

```sh
npm i @node-ts/bus-core @node-ts/bus-messages
```

To create a new service on a broker and a database, with a handler, a workflow and their tests:

```sh
npm create @node-ts/bus-app my-service -- --transport rabbitmq --persistence postgres
```

## Example

This saga ships an order once it's paid for, or cancels it if it isn't paid for in time. It runs in memory. Save it as `order.mts` and run it with `node order.mts`. It ships `order-1`, and cancels `order-2` after 5 seconds. It first warns that the timeouts are only in memory, and it keeps running until you press Ctrl+C:

{example}

## Docs

Each page is linked as markdown, which is at the page's address with `.md` added. All of them but the API reference and the upgrade guide are in one file, [llms-full.txt](https://node-ts.github.io/bus/llms-full.txt). An application that has `@node-ts/bus-core` installed also has a short guide for coding agents in `node_modules/@node-ts/bus-core/AGENTS.md`.

{toc}
