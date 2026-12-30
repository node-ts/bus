---
title: NestJS
titleTemplate: ':title module for events and sagas | @node-ts/bus'
description: Run a bus in a NestJS application with @node-ts/bus-nestjs, with handlers and workflows as providers and the bus started and stopped by Nest's lifecycle.
---

# NestJS

`@node-ts/bus-nestjs` runs a bus inside a [NestJS](https://nestjs.com) application. Class handlers and workflows are providers, resolved from Nest's container with their dependencies, function handlers close over providers they're given, and the bus is started and stopped with the application. This page covers registering the bus and its handlers, injecting the bus, the lifecycle, request-scoped providers, provisioning and testing.

<PackageBadge pkg="bus-nestjs" />

## Installation

For a new service, [create one](/getting-started/create-app#with-nestjs), which has the bus, a handler, a workflow, provisioning and tests set up:

```sh
npm create @node-ts/bus-app my-service -- --framework nestjs --transport rabbitmq --persistence postgres
```

To add the bus to an application you have, install it. It works with NestJS 11 and 12. `@node-ts/bus-messages` has the base classes for your messages, and `@node-ts/bus-rabbitmq` is the [transport](/transports) these examples use.

::: code-group

```sh [npm]
npm i @node-ts/bus-nestjs @node-ts/bus-core @node-ts/bus-messages @node-ts/bus-rabbitmq
```

```sh [pnpm]
pnpm add @node-ts/bus-nestjs @node-ts/bus-core @node-ts/bus-messages @node-ts/bus-rabbitmq
```

```sh [yarn]
yarn add @node-ts/bus-nestjs @node-ts/bus-core @node-ts/bus-messages @node-ts/bus-rabbitmq
```

:::

## Registering the bus

Import `BusModule.forRoot()` or `BusModule.forRootAsync()` once, in the root module. Its factory is given a [bus configuration](/getting-started/handling-messages) to add the transport, persistence, [message types](/guide/serializers/message-types) and anything else to, and `forRootAsync()` also gives it the providers in `inject`:

<<< @/snippets/nestjs.ts#app-module

`BusModule` adds the handlers and workflows of every module and a container backed by Nest's, then builds the bus. The configuration it gives the factory logs through Nest's `Logger`, so the bus' logs follow the application's log levels. Nest shows every level by default, and the bus logs several `debug` lines for each message: pass `logger: ['fatal', 'error', 'warn', 'log']` to `NestFactory.create()` to leave those out. Call `withLogger()` in the factory to log elsewhere. The module is global, so feature modules don't import it again.

## Handlers and workflows

A class handler or class workflow is a provider, with its dependencies injected by Nest. Decorate it with `@BusHandler()` or `@BusWorkflow()`, and add it to a module's `providers`:

<<< @/snippets/nestjs.ts#class-handler

Function handlers, and workflows declared with `defineWorkflow()`, are registered with `BusModule.forFeatureAsync()`, whose factory is given the providers they need. It runs once, when the application starts, so it can only inject singletons:

<<< @/snippets/nestjs.ts#function-handler

<<< @/snippets/nestjs.ts#feature-module

Class handlers and workflows can also be registered by listing them in `BusModule.forFeature()` instead of decorating them. That only registers them with the bus: they're still providers of your module, with their dependencies injected as usual:

<<< @/snippets/nestjs.ts#for-feature

### Factory providers

A decorated class can also be provided by a `useFactory` provider of any scope, with the class as its token:

<<< @/snippets/nestjs.ts#factory-provider

A request-scoped or transient factory creates nothing until a message is handled, so the token is all that names the class. Under another token, such as a string, the bus can't find it or warn about it, so its messages aren't handled. A `useExisting` alias adds nothing: the provider it points to is the one that counts.

Versions of `@node-ts/bus-nestjs` before 2.1 skipped request-scoped and transient factories, including those that inject a request-scoped provider, and on Nest 11.0 factories of any scope. When you upgrade an application that has one:

- Run `bus provision` before you deploy, unless the bus auto-provisions.
- If the bus has [message types](/guide/serializers/message-types), generate them again, so they cover the handler's messages.
- If you worked around it with a `handlerFor()` function that resolves the class, remove it, or each message is handled twice.

As with a class provider, the application fails to start if the bus rejects the class, such as one whose `handle` is an arrow function property, or if the bus it's decorated for isn't registered. When the bus fails to start, it logs which classes it newly registered, above the error.

The bus warns at startup about a decorated class it can't register, such as one whose factory returns an object that isn't an instance of it. To register it anyway, list it in `BusModule.forFeature()`.

To replace a handler in a test, use `overrideProvider().useValue()`, which the bus doesn't register. A factory that stands in for a request-scoped or transient factory can't be told apart from it, so the bus calls what it returns.

### Messages that need generated types

A message or workflow state with a field that JSON can't restore, such as a `Date`, needs [generated message types](/guide/serializers/message-types). The compiler can't see from a feature module whether the bus has them, so it rejects these registrations, naming the fields, until you set `generatedTypes: true`. The decorators, `forFeature()` and `forFeatureAsync()` all take it:

<<< @/snippets/nestjs.ts#generated-types

Then pass the types to the bus in `forRoot()`, with `withMessageTypes()`. If you don't, the application fails to start with `MessageTypesMissing`, which lists the messages. Once the bus has message types, everything it handles needs an entry in them, so generate them for every message. See [What JSON restores](/guide/serializers#what-json-restores) for the fields that need them.

### Registration errors

When the application starts, it fails with `BusClassNotProvided` if a class handler or workflow isn't a provider, and with `BusNotRegistered` if they're registered with a bus no `forRoot()` registers. Classes added to the bus in `forRoot()`'s `configure` are checked when the bus initializes, which throws `ContainerRegistrationsMissing`, listing every one that isn't a provider.

## Sending from a service

The bus is injected as `BusInstance`:

<<< @/snippets/nestjs.ts#inject-bus

The bus is built in `BusModule`'s `onModuleInit`, so use it from `onApplicationBootstrap()` or later, such as from a request handler, and not in a constructor, a factory provider or `onModuleInit()`. It throws `BusNotBuilt` if it's used before then, or rejects with it from an async method such as `send()`. Nest runs the `onModuleInit` of global modules first, so a `@Global()` module listed before `BusModule.forRoot()` can't use the bus in its `onModuleInit` either. Handlers send through their [handler context](/guide/dependency-injection#with-closures) rather than an injected bus.

## Several buses

Give each bus a name. A named bus is injected with `@InjectBus(name)`, and handlers are registered with it with `@BusHandler({ bus })`, `forFeature({ bus })` or `forFeatureAsync({ bus })`:

<<< @/snippets/nestjs.ts#named-buses

Each bus needs a transport of its own. See [Several buses in one process](/guide/multiple-buses).

## Starting and stopping

`BusModule` runs the bus with the application:

| Nest hook                | What happens to the bus                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onModuleInit`           | Built, with the handlers and workflows of every module                                                                                                                              |
| `onApplicationBootstrap` | Initialized, then started, unless it's send-only or has a `Receiver`. If either fails, it's disposed and the application fails to start                                             |
| `onModuleDestroy`        | Stopped, after the `onModuleDestroy` of every module that isn't global: it takes no more messages and finishes those it's handling, however long they take unless it has a deadline |
| `onApplicationShutdown`  | Disposed, after the `onApplicationShutdown` of every module that isn't global                                                                                                       |

`BusModule` is global, and Nest runs each shutdown hook of global modules after that hook of every module that isn't. So while other modules' `onModuleDestroy` run, the bus is still handling messages, and taking new ones. Release what handlers use, such as a database pool, in `beforeApplicationShutdown` or `onApplicationShutdown`, which run once the bus has stopped. Other `@Global()` modules run their hooks in import order relative to `BusModule`: one imported before `BusModule.forRoot()` shouldn't send from its `onApplicationBootstrap`, since the bus isn't initialized yet, and one imported after it runs its `onModuleDestroy` while the bus is still handling messages, so it should release resources in `beforeApplicationShutdown` or `onApplicationShutdown` too:

<<< @/snippets/nestjs.ts#release-resources

Give the bus [a deadline](/getting-started/shutting-down#giving-it-a-deadline) by calling `withShutdownTimeout()` in `configure`. It covers both hooks, and what other modules send or run in a `transaction()` in between, but not what their own hooks do otherwise. **To send while the application shuts down, do it in `beforeApplicationShutdown`** or `onApplicationShutdown`. The deadline doesn't cover a send in `onModuleDestroy`, since Nest calls that before the bus knows the application is closing, so it waits for a broker that doesn't answer.

The bus doesn't listen for `SIGINT` and `SIGTERM` itself, so call `enableShutdownHooks()`, or a `SIGTERM` ends the process without stopping it, and the messages it was handling are retried:

<<< @/snippets/nestjs.ts#main

Nest then ends the process with the same signal, so its exit code is 143 after a `SIGTERM`. For 0, call `enableShutdownHooks([], { useProcessExit: true })`. Nest ignores a second signal, so a handler that never finishes keeps the process running until it's killed.

In development, run `nest start --watch --no-shell`. Without `--no-shell`, a restart signals the shell that runs the app, and if `/bin/sh` stays running as its parent, as dash does on Debian and Ubuntu, Nest starts the new process as soon as the shell ends. The old one can still be finishing its messages, so the new one fails with `EADDRINUSE`, and nothing is left running.

Nest also runs `BusModule`'s `onApplicationBootstrap` before the root module's, so the bus may handle messages before the rest of the application has finished bootstrapping. For full control, set `lifecycle: 'manual'`, and initialize and start the bus yourself:

<<< @/snippets/nestjs.ts#manual-lifecycle

It's still stopped and disposed with the application. To stop it before anything else shuts down, stop it before closing the application:

<<< @/snippets/nestjs.ts#manual-stop

Provide class handlers and workflows in modules the application imports, not in ones loaded with Nest's `LazyModuleLoader`. The `ModuleRef` the bus resolves them with keeps the list of providers from the first time it's used, so it doesn't find a module loaded after that, even if you call `initialize()` again.

## Health checks

[`bus.health()`](/guide/health-checks) has an answer for each kind of probe. With [`@nestjs/terminus`](https://docs.nestjs.com/recipes/terminus):

<<< @/snippets/nestjs-health.ts#controller

Without it, answer with a 503 by throwing Nest's `ServiceUnavailableException` when `live` or `ready` is false. The application only listens once the bus has started, so until then a probe can't connect, which counts as a failure. On Kubernetes, give the liveness probe an `initialDelaySeconds` that's longer than that takes.

## Request-scoped providers

The bus resolves class handlers and workflows for each message. Request-scoped providers, and providers that depend on them, get a request scope for each delivery of a message, shared by every handler and workflow that handles it, including all the workflow instances a `when` matches. A retry of the message is a new delivery, so it gets new request-scoped providers rather than those of the attempt that failed, and so does each send of the same message object. Nest's `REQUEST` is a `BusRequest`, with the message and its attributes:

<<< @/snippets/nestjs.ts#request-scope

Class workflows are only resolved to handle a message, so a request-scoped workflow, and the request-scoped providers it depends on, can read `REQUEST` in their constructors. The bus reads a class workflow's `configureWorkflow()` without creating it (see [Writing a workflow](/guide/workflows/creating-a-workflow#declaring-the-workflow)).

[Durable providers](https://docs.nestjs.com/fundamentals/injection-scopes#durable-providers) are also created for each delivery, since the bus doesn't apply Nest's `ContextIdStrategy`.

Outside `BusModule`, `nestContainer(moduleRef)` gives `withContainer()` the same container adapter.

## Provisioning

[`bus provision`](/guide/provisioning) needs the bus with every handler and workflow, which only exist once the application has started. Export `createBusForProvisioning()` from a module of its own. It creates the application as a standalone application context in which the bus is built but never initialized or started:

<<< @/snippets/nestjs.ts#provisioning

```sh
npx bus provision dist/provision-bus.js
```

Creating the application runs the hooks of its other providers, so keep anything that shouldn't happen during a deploy out of them. `bus provision` exits when it's done, without closing the application.

## Testing

Handlers are plain classes and functions, so unit test them without Nest, with fakes of their dependencies and the [fake handler context](/guide/testing#testing-a-handler):

<<< @/snippets/nestjs-testing.ts#unit

To test a module, use Nest's `Test.createTestingModule()` with an `InMemoryQueue`. `init()` starts the bus, `queue.idle()` waits until it has handled every message, and `close()` stops and disposes it:

<<< @/snippets/nestjs-testing.ts#testing-module

## See also

- [Dependency injection](/guide/dependency-injection)
- [Provisioning](/guide/provisioning)
- [Testing](/guide/testing)
- [Using an ORM with the outbox](/guide/outbox-orms), such as TypeORM or Prisma
- [`BusModule`](/api/bus-nestjs/classes/BusModule) in the API reference
