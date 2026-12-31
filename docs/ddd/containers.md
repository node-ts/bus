---
title: NestJS and other containers
titleTemplate: 'DDD with NestJS in TypeScript | @node-ts/ddd'
description: Use DDD repositories with NestJS or another container. Inject a repository into services and message handlers, without changing your domain.
---

# NestJS and other containers

You don't need a container: the rest of the guide passes the repository to a function, or imports it. If your application has one, this page shows how to inject the repository into classes. The [order](/ddd/aggregates) and its [repository](/ddd/repositories) stay as they are.

A container finds things by their class, and a repository has none. So give it one:

<<< @/snippets/ddd/orders.ts#orders

`Client` is the type of [your transaction](/ddd/repositories#change-one), from the store.

## NestJS

Provide the repository under that class, and inject it into a service:

<<< @/snippets/ddd/order-nestjs.ts#module

With Prisma or another ORM, inject that instead of the pool, and use its own transactions.

## Handlers of the bus

If you [publish events](/ddd/integration-events), the repository takes the context of the bus:

<<< @/snippets/ddd/orders-bus.ts#orders

The [NestJS module](/guide/nestjs) of the bus finds the handler:

<<< @/snippets/ddd/order-nestjs-bus.ts#module

`BusModule.forRoot()` needs `withOutbox()` in its `configure`.

## Other containers

It works the same with any container, such as inversify: bind `Orders` to your repository. For handlers, give the bus your container with [`withContainer()`](/guide/dependency-injection#with-a-container).

## See also

- [NestJS](/guide/nestjs), with the bus
- [Dependency injection](/guide/dependency-injection)
