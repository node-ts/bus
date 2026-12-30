---
title: Tutorial
titleTemplate: ':title: event-driven microservices in TypeScript | @node-ts/bus'
description: Build an order system of three TypeScript services with commands, events, retries, dead letters and a saga, on RabbitMQ and Postgres.
next:
  text: 1. A first message
  link: /tutorial/first-message
---

# Tutorial

This tutorial builds an online shop's order system, from one service in memory to three services in containers. You'll write every file yourself, and every page ends with something you run and see. Start here to learn the bus by using it. For the ideas behind it first, read [Concepts](/guide/concepts).

<Diagram src="/diagrams/order-fulfilment.svg" alt="Sales publishes OrderPlaced, which Shipping handles. Shipping sends RequestPayment and RefundPayment to Billing. Billing publishes PaymentReceived, which Shipping and Sales handle. Shipping publishes OrderShipped or OrderCancelled, which Sales handles." caption="What you'll have at the end" />

- **Sales** takes orders, and hears what happens to them.
- **Billing** charges customers, and refunds them.
- **Shipping** sets the goods aside, asks for the payment, and ships them once they're paid for. If that takes too long, it cancels the order.

## The pages

1. [A first message](/tutorial/first-message): Sales handles a command, in memory.
2. [A broker and a database](/tutorial/broker-and-database): Sales runs on RabbitMQ and Postgres, and orders survive a restart.
3. [A second service](/tutorial/second-service): Billing takes payments, and can be down without losing any.
4. [When things fail](/tutorial/failures): a payment is retried, moved to the dead letter queue and replayed.
5. [A saga](/tutorial/saga): Shipping follows each order over time, with a timeout and a refund.
6. [Everything in containers](/tutorial/containers): the whole shop starts with one command.

## Before you start

You need:

- **[Node.js](https://nodejs.org) 24 or later.** `node --version` tells you which you have.
- **[Docker](https://docs.docker.com/get-started/get-docker/) with Docker Compose**, from page 2. `docker compose version` tells you whether you have it.
- **A Unix shell**, for the commands: any terminal on macOS or Linux, and [WSL](https://learn.microsoft.com/windows/wsl/install) on Windows.

You should know some TypeScript. You don't need to know RabbitMQ, Postgres or Docker.

The commands all run in one folder, the project's, in up to four terminals. A command with a name above it, such as **Sales**, keeps running in a terminal of its own, so that you can watch it. Run the others in a spare terminal. When a page shows files, each tab is a file, and you need all of them.

The output of such a terminal has its name above it too. In output, `…` stands for what's different each time or not worth reading, such as an order's id.

::: tip Only want the result?
It's in [`examples/order-fulfilment`](https://github.com/node-ts/bus/tree/master/examples/order-fulfilment). Copy the folder and run `docker compose up --build` in it. To create a single service of your own, use [`npm create @node-ts/bus-app`](/getting-started/create-app).
:::

## See also

- [Concepts](/guide/concepts), the same ideas without the code
- [Splitting a system into services](/guide/splitting-a-system), for why the shop is divided this way
