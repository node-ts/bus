---
title: 6. Everything in containers
description: Build an image for each TypeScript service, and start the broker, the database and every service with one docker compose up.
next:
  text: Concepts
  link: /guide/concepts
---

# 6. Everything in containers

So far the services ran on your machine, and only the broker and the database in containers. On this page everything does, which is also how you'd deploy it: an image for each service, and a step that provisions before they start.

## Build the images

One `Dockerfile` builds every service. `SERVICE` says which:

::: code-group

<<< @/../examples/order-fulfilment/Dockerfile{dockerfile} [Dockerfile]

<<< @/../examples/order-fulfilment/.dockerignore{sh} [.dockerignore]

<<< @/../examples/order-fulfilment/compose.yaml{1,36-80} [compose.yaml]

:::

If you changed a port on page 2, change it in this `compose.yaml` too.

- **`provision`** runs first, and the services wait until it has succeeded. In production it's a step of your deployment, with its own credentials.
- **The settings** aren't in the images. In a container the broker is at `rabbitmq` rather than `localhost`.
- **`init` and `stop_grace_period`** let a service [finish its message](/getting-started/shutting-down#in-a-container) before it's stopped.

## Run it

Press Ctrl+C in every terminal. The services in the containers would share the queues with those. Then start the shop:

::: code-group

```sh [Shop]
docker compose up --build
```

:::

The first time, building the images takes a few minutes. It's ready once every service is waiting:

::: code-group

```text [Shop]
sales-1 | Waiting for messages. Press Ctrl+C to stop.
billing-1 | Waiting for messages. Press Ctrl+C to stop.
shipping-1 | Waiting for messages. Press Ctrl+C to stop.
```

:::

Then place an order. It's the same command as before, since the containers publish the broker's port:

```sh
npm run order
```

::: code-group

```text [Shop]
sales-1 | Placed order-… for a kettle
shipping-1 | Set a kettle aside for order-…
billing-1 | Charged $45.00 for order-…
sales-1 | order-… is paid
shipping-1 | Shipped a kettle for order-…
sales-1 | order-… is on its way
```

:::

Press Ctrl+C in the Shop terminal to stop it. This removes the containers, and everything in them:

```sh
docker compose down --volumes
```

## Where to go next

You've used most of the bus. To make this into something real:

- **Save your own data in the handler's transaction**, such as the status of each order in Sales. [The outbox](/guide/outbox#writing-your-own-data-in-the-transaction) shows how.
- **Place orders from your website.** Any process with a bus can send. Unlike `place-order.ts`, which borrows the configuration of Sales, give your website one of its own, with [`asSendOnly()`](/guide/provisioning) and no handlers. It then needs no queue.
- **Go to production.** [Monitoring and scaling](/guide/scaling-and-monitoring) has queue names, concurrency and what to alert on, and [provisioning](/guide/provisioning) the permissions each service needs.
- **Change a message** that's in use without breaking a service, as in [Splitting a system into services](/guide/splitting-a-system#changing-a-message).
- **Use another broker or database.** In the code, only `transport.ts` and `persistence.ts` change. Their packages in `package.json`, the containers in `compose.yaml` and the settings in `.env` change with them. See [Transports](/transports) and [Persistence](/persistence).
- **Start your own service** with [`npm create @node-ts/bus-app`](/getting-started/create-app). It has the same files as Sales.

## See also

- [`examples/order-fulfilment`](https://github.com/node-ts/bus/tree/master/examples/order-fulfilment), the finished project
- [AWS Lambda (SQS)](/transports/sqs-lambda), to run handlers as functions instead of containers
