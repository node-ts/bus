---
title: DDD tutorial
titleTemplate: 'Domain-driven design tutorial in TypeScript | @node-ts/ddd'
description: Build a DDD aggregate in TypeScript from an empty folder. Test its rules, save it in Postgres, and then publish its domain events to other services.
---

# DDD tutorial

This tutorial builds the part of a shop that keeps orders. It starts in an empty folder, and ends with an order that protects its own rules, is saved in Postgres, and tells other services what happened to it. On the way, a payment and a cancellation change it at the same moment. Every page ends with something you run and see.

1. [An aggregate and its rules](/ddd/tutorial/aggregate): an order, tested without a database or a bus.
2. [In Postgres](/ddd/tutorial/postgres): the order is saved, and two changes at once can't overwrite each other.
3. [On the bus](/ddd/tutorial/handlers): a message cancels the order, and other services hear of it.

If you don't need other services to hear of anything, stop after page 2. Only page 3 uses [@node-ts/bus](/guide/concepts).

You need [Node.js](https://nodejs.org) 24 or later, and from page 2 [Docker](https://docs.docker.com/get-started/get-docker/) with Docker Compose. You should know some TypeScript, but nothing about DDD or the bus.

In output, `…` stands for what's different each time or not worth reading.

::: tip Only want the result?
It's in [`examples/ddd-order`](https://github.com/node-ts/bus/tree/master/examples/ddd-order).
:::

## See also

- [Domain-driven design](/ddd), for the ideas and when they're worth it
- [The bus' own tutorial](/tutorial), which builds a system of three services
