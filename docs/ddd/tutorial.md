---
title: DDD tutorial
titleTemplate: 'Domain-driven design tutorial in TypeScript | @node-ts/ddd'
description: Build a DDD aggregate in TypeScript from an empty folder. Test its rules, publish its domain events, and save it in Postgres in one transaction.
next:
  text: 1. An aggregate and its rules
  link: /ddd/tutorial/aggregate
---

# DDD tutorial

This tutorial builds the part of a shop that keeps orders. It starts in an empty folder, and ends with an order that protects its own rules, is saved in Postgres, and tells other services what happened to it. Every page ends with something you run and see.

1. [An aggregate and its rules](/ddd/tutorial/aggregate): an order, tested without a database or a bus.
2. [On the bus](/ddd/tutorial/handlers): a message cancels an order, and others hear of it.
3. [In Postgres](/ddd/tutorial/postgres): the order and its events are saved together.

You need [Node.js](https://nodejs.org) 24 or later, and for page 3 [Docker](https://docs.docker.com/get-started/get-docker/) with Docker Compose. You should know some TypeScript, but nothing about DDD or the bus.

In output, `…` stands for what's different each time or not worth reading.

::: tip Only want the result?
It's in [`examples/ddd-order`](https://github.com/node-ts/bus/tree/master/examples/ddd-order).
:::

## See also

- [Domain-driven design](/ddd), for the ideas and when they're worth it
- [The bus' own tutorial](/tutorial), which builds a system of three services
