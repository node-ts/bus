---
title: 2. A broker and a database
description: Move a TypeScript service from the in-memory queue to RabbitMQ and Postgres. Start them, provision, run and stop, and recognise a wrong host, port or password.
---

# 2. A broker and a database

A **broker**, here RabbitMQ, keeps the messages while they wait, and carries them between services. A **database**, here Postgres, keeps what must not be forgotten between messages. On this page Sales moves to both. Its handler doesn't change.

## Start them

Docker Compose runs both on your machine. The services find them with the settings in `.env`:

::: code-group

<<< @/tutorial/steps/broker-and-database/compose.yaml [compose.yaml]

<<< @/../examples/order-fulfilment/.env{sh} [.env]

:::

```sh
docker compose up -d --wait
```

The first time, this downloads them. It returns once both are ready. If it says that a port is already allocated, something else on your machine uses it: change the first number of that port in `compose.yaml`, such as `127.0.0.1:5433:5432`, and the port in `.env` to match.

## Connect Sales to them

Sales gets a file for its settings, one for the broker and one for the database:

::: code-group

<<< @/../examples/order-fulfilment/sales/src/env.ts [sales/src/env.ts]

<<< @/../examples/order-fulfilment/sales/src/transport.ts [sales/src/transport.ts]

<<< @/../examples/order-fulfilment/sales/src/persistence.ts [sales/src/persistence.ts]

:::

`queueName` is the queue that Sales reads. Every service has its own.

Then use them in `bus.ts`, add their packages to `package.json`, and let `index.ts` only run the service. The order now comes from a script of its own, `place-order.ts`. The highlighted lines are the ones that changed:

::: code-group

<<< @/tutorial/steps/broker-and-database/sales/src/bus.ts{2-3,5,8,11-20} [sales/src/bus.ts]

<<< @/../examples/order-fulfilment/sales/package.json{9-10,16-17} [sales/package.json]

<<< @/../examples/order-fulfilment/sales/src/index.ts [sales/src/index.ts]

<<< @/../examples/order-fulfilment/sales/src/place-order.ts [sales/src/place-order.ts]

:::

`withOutbox()` handles each message in a database transaction, together with the messages its handler sends. So if Sales crashes halfway, the order is handled again, and `OrderPlaced` is neither lost nor published for an order that failed.

```sh
npm install
```

## Create the queues and tables

A service never creates its own queues and tables. A separate command does, which needs more permissions than the service should have. This is called **provisioning**:

```sh
npm run provision
```

```text
PostgresPersistence (6 resources)
…
RabbitMqTransport (… resources)
…
```

It lists what it created, such as the queue `sales`. Most of the list are queues in which messages wait before they're retried. It's safe to run again, and you'll do so whenever you add a message, a handler or a service. If you forget it, the service stops at once with `ResourcesNotProvisioned`, which says what's missing. `withResourceVerification({ sentMessages: true })` in `bus.ts` has it [check the messages it sends](/guide/provisioning#checking-the-messages-a-bus-sends) too.

## Run it

::: code-group

```sh [Sales]
npm run dev -w sales
```

:::

::: code-group

```text [Sales]
Waiting for messages. Press Ctrl+C to stop.
```

:::

Place an order from another terminal:

```sh
npm run order
```

```text
Asked Sales for order-…
```

And Sales has it:

::: code-group

```text [Sales]
Placed order-… for a kettle
```

:::

## Stop it, and lose nothing

Press Ctrl+C in the Sales terminal. The bus finishes the message it's handling, if there is one, and closes its connections. Then place an order while nobody is there to take it:

```sh
npm run order
```

The order waits in RabbitMQ. Start Sales again, and it's handled straight away:

::: code-group

```sh [Sales]
npm run dev -w sales
```

:::

::: code-group

```text [Sales]
Waiting for messages. Press Ctrl+C to stop.
Placed order-… for a kettle
```

:::

Leave Sales running for the next page, or press Ctrl+C. `docker compose stop` stops the broker and the database but keeps what's in them, and `docker compose up -d --wait` starts them again. `docker compose down --volumes` removes them with everything in them, after which you need to provision again.

## When it can't connect

If the broker or the database can't be reached, the service ends at once, with an error that says which of the two it was, where it looked, which setting to check, and what went wrong. Try it with a wrong port. A variable in front of a command wins over `.env`:

```sh
RABBITMQ_URL=amqp://guest:guest@localhost:5679 npm run dev -w sales
```

```text
Error: RabbitMqTransport can't connect to RabbitMQ at localhost:5679. …
… Check its `connectionString` setting: connect ECONNREFUSED 127.0.0.1:5679
```

It's one long line, cut in two here, above the stack of file names. The setting is in `transport.ts`, which reads it from `RABBITMQ_URL`. This is what the end of the line means:

| It ends with                     | What's wrong                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `ECONNREFUSED`                   | Nothing listens on that port. The port is wrong, or the container isn't running: `docker compose ps` shows both           |
| `ENOTFOUND` or `EAI_AGAIN`       | There's no such host. On your machine it's `localhost`, and in a container it's the name of the service in `compose.yaml` |
| `ACCESS_REFUSED`                 | RabbitMQ doesn't know the user or password in `RABBITMQ_URL`                                                              |
| `Expected ConnectionOpenOk`      | The virtual host, which is what follows the port in `RABBITMQ_URL`, doesn't exist, or the user has no access to it        |
| `password authentication failed` | The same for Postgres and `DATABASE_URL`                                                                                  |
| `database "…" does not exist`    | The name at the end of `DATABASE_URL` is wrong                                                                            |

A wrong password for Postgres looks like this. If you changed its port, change it in the command too:

```sh
DATABASE_URL=postgres://postgres:wrong@localhost:5432/postgres npm run dev -w sales
```

```text
error: PostgresPersistence can't connect to Postgres at localhost:5432. …
… Check its `connection` setting: password authentication failed for user "postgres"
```

::: warning Changed the password in compose.yaml?
Postgres only reads `POSTGRES_PASSWORD` when it creates its data. Run `docker compose down --volumes` first, which deletes that data.
:::

## What you have

Orders survive a restart, and anything that reaches the broker can place them. On the [next page](/tutorial/second-service), a second service does its part.

## See also

- [Provisioning](/guide/provisioning)
- [Transactional outbox](/guide/outbox)
- [Transports](/transports) and [persistence](/persistence), for the other brokers and databases
