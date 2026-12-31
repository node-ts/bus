---
title: NestJS and other containers
titleTemplate: 'DDD with NestJS in TypeScript | @node-ts/ddd'
description: Use DDD repositories with NestJS or another container. Inject a repository through dependency injection, without changing your domain.
---

# NestJS and other containers

::: info The examples use the bus
They inject a repository into handlers of [@node-ts/bus](/guide/concepts). Without it, inject one into a controller or a service in the same way, as a `Repository<Order, PoolClient>`, or whatever [your transaction](/ddd/repositories#change-one) is.
:::

You don't need a container: the rest of the guide passes the repository to a function, or imports it. If your application has one, this page shows how to inject the repository into classes. The [order](/ddd/aggregates) and its [repository](/ddd/repositories) stay as they are.

A container finds things by their class, and a repository has none. So give it one:

<<< @/snippets/ddd/orders.ts#orders

## NestJS

Provide the repository under that class. The [NestJS module](/guide/nestjs) of the bus finds the handler:

<<< @/snippets/ddd/order-nestjs.ts#module

`BusModule.forRoot()` needs `withOutbox()` in its `configure`.

## Other containers

It works the same with any container, such as inversify: bind `Orders` to your repository, and give the bus your container with [`withContainer()`](/guide/dependency-injection#with-a-container).

## See also

- [NestJS](/guide/nestjs)
- [Dependency injection](/guide/dependency-injection)
