---
title: Dependency injection
description: Give handlers their dependencies with closures, or resolve class handlers and workflows from your IoC container.
---

# Dependency injection

Handlers need dependencies such as repositories and API clients. This page covers the two ways to give them those: closures, which need nothing extra, and an adapter to an IoC container, for class handlers and workflows.

## Choosing a style

Every feature of the bus works in each of these styles, and one bus can mix them:

| Style                            | Handlers are                       | Dependencies come from                             | Choose it when                                                            |
| -------------------------------- | ---------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------- |
| [Functions](#with-closures)      | `handlerFor` and `defineWorkflow`  | The arguments of a function that makes the handler | You have no container. It's the least code, and the default in these docs |
| [A container](#with-a-container) | Classes                            | Your container, through `withContainer()`          | Your application already uses one, such as inversify, tsyringe or awilix  |
| [NestJS](/guide/nestjs)          | Providers, as classes or functions | Nest's container                                   | Your application is a NestJS one                                          |

Don't add a container just for the bus. To see each run, look at the [tutorial](/tutorial) for functions, [`examples/inversify`](https://github.com/node-ts/bus/tree/master/examples/inversify) for a container, and the [NestJS](/guide/nestjs) page.

## With closures

A function handler gets its dependencies from the scope it's declared in. To swap them in tests, declare the handler in a function that takes them:

<<< @/snippets/dependency-injection.ts#closure

A handler doesn't need the bus injected to send or publish: it uses its [`HandlerContext`](/api/bus-core/interfaces/HandlerContext), which is bound to the bus that received the message. Code outside handlers that only sends and publishes can depend on the [`BusSender`](/api/bus-core/interfaces/BusSender) interface, which both `BusInstance` and `HandlerContext` implement, so it can be given either, or a fake in tests.

## With a container

Class handlers and class workflows are constructed for each message. Without a container, the bus constructs them with `new` and no arguments, and `build()` throws `ContainerNotRegistered` for a class handler or workflow whose constructor takes some. Optional parameters count, but those with a default value don't.

<<< @/snippets/dependency-injection.ts#class-handler

To construct them with their dependencies, pass an adapter to your IoC container with `withContainer()`. Its `get` returns an instance of the class it's given, and its optional `isRegistered` lets the bus [check your registrations](#checking-registrations-at-startup). This example works with [inversify](https://www.npmjs.com/package/inversify), or any container that resolves instances by class:

<<< @/snippets/dependency-injection.ts#container

`get` may return a promise.

In a NestJS application, [`@node-ts/bus-nestjs`](/guide/nestjs) registers handlers and workflows as providers and resolves them from Nest's container.

## Checking registrations at startup

Classes are only resolved to handle a message, so one you forgot to register would otherwise fail when its first message arrives. If the adapter has `isRegistered`, `initialize()` calls it for every class handler and workflow, and throws `ContainerRegistrationsMissing`, listing every class it returns `false` for. Nothing has been connected or provisioned by then. A class it throws for is listed too, with the error.

`isRegistered` answers whether `get` can return an instance of the class, and may return a promise:

| Container | `isRegistered`                         | Leave it out when                                                                                       |
| --------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| inversify | `container.isBound(type)`              | The container uses `autobind`, or `autoBindInjectable` before version 7                                 |
| tsyringe  | `container.isRegistered(type, true)`   | You don't register every handler and workflow, since tsyringe constructs classes that aren't registered |
| awilix    | `container.hasRegistration(type.name)` | `get` uses `container.build(type)`, which constructs classes that aren't registered                     |
| NestJS    | Included in `nestContainer(moduleRef)` |                                                                                                         |

::: warning
Leave `isRegistered` out if the container can construct a class it has no registration for. It returns `false` for those, so a bus that works would fail to start.
:::

Only the classes themselves are checked, not their dependencies. Send-only buses aren't checked, since they handle nothing, and neither is [provisioning or pruning](/guide/provisioning), which never use the container.

## A scope per message

`get` is also given a [`ContainerContext`](/api/bus-core/interfaces/ContainerContext): the message being handled, its attributes, and its delivery, the `transportMessage` the bus read from the transport. Every class handler and workflow that handles one delivery is given the same `transportMessage`, and each retry of the message gets a new one, as does each send of the same message. To give a message's handlers dependencies of their own, such as a tenant's repository or a logger that carries the message's id, key a child container on it:

<<< @/snippets/dependency-injection.ts#scope-per-delivery

Key it on the `transportMessage`, not the `message`. A transport may hand out the same message object again when it retries it, and the same object can be sent more than once, so a scope keyed on the message would give a retry the dependencies of the attempt that failed. A `WeakMap` drops each scope once its delivery has been handled.

The bus only drops the scope: it doesn't dispose anything in it. If a scope holds something to release, such as a database connection, release it in the `finally` of an `incoming` [middleware](/guide/middleware), whose `context.transportMessage` is the same key. For a database transaction that commits with the messages a handler sends, use the [outbox](/guide/outbox) instead.

## See also

- [Commands](/guide/messages/commands), for class handlers
- [NestJS](/guide/nestjs)
- [Creating a workflow](/guide/workflows/creating-a-workflow), for class workflows
- [`ContainerAdapter`](/api/bus-core/interfaces/ContainerAdapter) in the API reference
