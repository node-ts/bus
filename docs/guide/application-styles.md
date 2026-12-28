---
title: Application styles
description: Write handlers and workflows as plain functions, as classes resolved from your IoC container, or inside a framework such as NestJS.
---

# Application styles

A bus works without a dependency injection container or a framework. This page compares the three ways to write an application with it: function handlers with no container, classes resolved from your IoC container, and a framework such as NestJS. The bus' own APIs are the same whichever you choose, so a service can move between them without changing its messages or transport.

## Functions, with no container

Handlers are plain functions made with `handlerFor()`, and workflows are declared with `defineWorkflow()`. Dependencies come from the scope where the handler is declared, such as a repository or API client passed into a function that returns the handler. There are no decorators, no container and nothing to register beyond the handler itself. In tests, call the function with a fake [handler context](/api/bus-core/interfaces/HandlerContext) and your own fakes.

<<< @/snippets/dependency-injection.ts#closure

This is the shortest path for a new service, a service with few dependencies, and code that should be tested as plain functions. See [Handling messages](/getting-started/handling-messages) and [Workflows](/guide/workflows/creating-a-workflow) for the full setup.

## Classes with a container

Class handlers implement `Handler<T>`, and class workflows extend `Workflow`. Their constructor dependencies are resolved when a message arrives. Pass an adapter to your container with `withContainer()`, and give it `isRegistered` so `initialize()` fails at startup, listing any handler or workflow that isn't registered.

<<< @/snippets/dependency-injection.ts#class-handler

<<< @/snippets/dependency-injection.ts#container

Use this when your application already has an IoC container, or your handlers need per-message scoped dependencies such as a tenant's repository. [Dependency injection](/guide/dependency-injection) covers scopes per delivery, checking registrations and the container adapters.

## Framework: NestJS

With [`@node-ts/bus-nestjs`](/guide/nestjs), the bus is a NestJS module. Class handlers and workflows are providers and are resolved from Nest's container, function handlers get their dependencies from a feature module's factory, and Nest's lifecycle stops and disposes the bus with the application. Choose this when the rest of the service is already a NestJS application.

<<< @/snippets/nestjs.ts#app-module

See [NestJS](/guide/nestjs) for handlers, sending from a service, request-scoped providers and testing.

## See also

- [Dependency injection](/guide/dependency-injection)
- [NestJS](/guide/nestjs)
- [Several buses](/guide/multiple-buses)
