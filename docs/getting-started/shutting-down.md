---
title: Shutting down cleanly
description: Let the bus finish the messages it's handling before your application exits.
next:
  text: Tutorial
  link: /tutorial
---

# Shutting down cleanly

An application should finish the messages it has read from the queue, and read no more, before it exits. That happens when you press Ctrl+C, when a process manager sends a signal such as `kill -INT 1234`, or when the pod, container or host it runs on is stopping. This page covers what the bus does by default and how to take over shutdown yourself.

## The default

The bus listens for `SIGINT` and `SIGTERM`. When one arrives, it reads no more messages, waits for the handlers that are running, and closes its connections to the transport and persistence. The process then ends by itself, if nothing else keeps it running, such as an HTTP server. The bus never calls `process.exit()`.

A second signal ends the process at once, even if a handler never finishes. Messages that were being handled are delivered again. Signals that arrive within a second of the first don't count, since one Ctrl+C can arrive several times when a tool such as npm or nodemon passes it on.

If no bus in the process handles messages, because they're send-only or haven't finished `initialize()`, a signal ends the process at once, as it does without a bus.

A container needs [an init process](#in-a-container) for a signal to end the process at once.

### In a container

- **Start it with `node dist/index.js`** rather than `npm start`. On images based on Debian, such as `node:24`, npm doesn't pass the `SIGTERM` of `docker stop` or Kubernetes on to your application, so it ends without finishing its messages.
- **Run it with an init process**: `docker run --init`, `init: true` in Docker Compose, `initProcessEnabled` on Amazon ECS, or `shareProcessNamespace: true` in a Kubernetes pod. Without one, your application is process 1 of the container, and Linux ignores a signal that process 1 doesn't listen for. One that arrives while your application is still loading is lost, and it then runs until it's killed.
- **Give it 30 seconds to end.** Docker kills a container 10 seconds after the signal, and the bus can need longer. On [Amazon SQS](/transports/amazon-sqs#shutting-down) that happens even when no handler is running. Use `docker run --stop-timeout 30`, or `stop_grace_period: 30s` in Docker Compose. Kubernetes and Amazon ECS give 30 seconds by default.

As process 1, a second signal does nothing, so a handler that never finishes keeps the container running until it's killed. Nor does a signal end a process that only sends, unless your application listens for it. The first signal still disposes a bus that handles messages. If it's still connecting, it's disposed once it has connected, or after 25 seconds.

## Shutting down yourself

An application that closes other things too, such as an HTTP server, listens for the signals itself. **When anything other than a bus listens for the signal, the bus only stops.** It finishes its messages but stays connected, so you can still send. Call `dispose()` once you're done:

<<< @/snippets/shutting-down.ts#dispose

If nothing has called `dispose()` 5 seconds after the bus stopped, and the process is still running, the bus logs a warning. If the process doesn't end after a signal, look for:

- **A listener that a library adds.** It counts too, so call `dispose()` from a listener of your own. OpenTelemetry's `@opentelemetry/auto-instrumentations-node/register` adds one for `SIGTERM`, for example.
- **A client or connection pool that you made** and passed to a transport. The bus doesn't close those, so close them yourself after `dispose()`. It does close one that you passed to the [Postgres](/persistence/postgres#configuration) or [MongoDB](/persistence/mongodb#configuration) persistence.

Hosts that own shutdown, such as NestJS or AWS Lambda, call `stop()` and `dispose()` at their own time. Pass `withInterruptSignals([])` there, so the bus doesn't listen at all. `@node-ts/bus-nestjs` does that for you.

## What `dispose()` waits for

`dispose()` can be called at any time, including while the bus is connecting, starting or stopping. The bus stops receiving, then waits for:

1. **Your code that has begun**, for as long as it takes: handlers, middleware and the work you pass to `transaction()`, including for messages it has already received. Nothing is closed before then. So that it finishes in time, give the process longer to end than your slowest handler takes.
2. **The broker and database**, for 25 seconds from when none of that code is running. If they don't answer by then, the bus closes its connections anyway, so that the process can exit. It logs an error with the ids of the messages it was still settling, which are delivered again.

It doesn't wait for a `transaction()` that you call after `dispose()`, so stop taking requests first.

Kubernetes ends a pod after 30 seconds by default. Raise `terminationGracePeriodSeconds` if a handler can take more than a few seconds.

::: warning
Code that never finishes holds up `dispose()` for good. That includes a handler that waits for an API or database that doesn't answer, even through the bus' own transaction (`postgresTransaction(ctx)`), and middleware that sends a message while the broker doesn't answer, so give those calls a timeout.

For the same reason, don't await `dispose()`, or `stop()` and then `start()`, inside a handler or middleware: each would wait for the other.
:::

A bus can't be used again once it's disposed. To pause it instead, call `bus.stop()` and later `bus.start()`. You don't have to wait for one before calling the other: the bus finishes stopping before it starts. `stop()` waits for the same things, but closes nothing: if the broker or database doesn't answer in time, it logs an error and resolves while the bus is still stopping. You can call it on a bus that's already stopping or stopped, such as after a signal.

To shut down on other signals as well, pass all the signals the bus should listen for. They replace the defaults:

<<< @/snippets/shutting-down.ts#signals

## See also

- [Middleware](/guide/middleware), to run code around every message the bus handles
- [Long tasks](/guide/long-running-processes), for work that takes longer than a shutdown can wait
- [`BusInstance`](/api/bus-core/classes/BusInstance) in the API reference
