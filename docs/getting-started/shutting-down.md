---
title: Shutting down cleanly
description: Shut down a Node.js service gracefully, by letting the bus finish the messages it's handling before the process exits.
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
- **Give it 30 seconds to end**, and the bus [a deadline](#giving-it-a-deadline) of 25. Docker kills a container 10 seconds after the signal, and the bus can need longer. On [Amazon SQS](/transports/amazon-sqs#shutting-down) that happens even when no handler is running. Use `docker run --stop-timeout 30`, or `stop_grace_period: 30s` in Docker Compose. Kubernetes and Amazon ECS give 30 seconds by default.

As process 1, a second signal does nothing, so a handler that never finishes keeps the container running until it's killed. Nor does a signal end a process that only sends, unless your application listens for it. The first signal still disposes a bus that handles messages. If it's still connecting, it's disposed once it has connected, or after 25 seconds.

## Shutting down yourself

An application that closes other things too, such as an HTTP server, listens for the signals itself. **When anything other than a bus listens for the signal, the bus only stops.** It finishes its messages but stays connected, so you can still send. Call `dispose()` once you're done:

<<< @/snippets/shutting-down.ts#dispose

If nothing has called `dispose()` 5 seconds after the bus stopped, and the process is still running, the bus logs a warning. If the process doesn't end after a signal, look for:

- **A listener that a library adds.** It counts too, so call `dispose()` from a listener of your own. OpenTelemetry's `@opentelemetry/auto-instrumentations-node/register` adds one for `SIGTERM`, for example.
- **A client or connection pool that you made** and passed to a transport. The bus doesn't close those, so close them yourself after `dispose()`. It does close one that you passed to the [Postgres](/persistence/postgres#configuration), [MySQL](/persistence/mysql#configuration) or [MongoDB](/persistence/mongodb#configuration) persistence.

Hosts that own shutdown, such as NestJS or AWS Lambda, call `stop()` and `dispose()` at their own time. Pass `withInterruptSignals([])` there, so the bus doesn't listen at all. `@node-ts/bus-nestjs` does that for you.

## Giving it a deadline

A platform kills a process that takes too long to end, and what it was doing is cut off at any point. `withShutdownTimeout()` has the bus stop in time by itself:

<<< @/snippets/shutdown-deadline.ts#timeout

`stop()` and `dispose()` share this time, and it isn't used up in between. There's **no limit by default**, so set it 5 seconds below what your platform gives the process:

| Platform               | Gives by default                                     | Set                                         |
| ---------------------- | ---------------------------------------------------- | ------------------------------------------- |
| Kubernetes             | 30 seconds, `terminationGracePeriodSeconds`          | `25_000`                                    |
| Amazon ECS             | 30 seconds, `stopTimeout`                            | `25_000`                                    |
| Docker, Docker Compose | 10 seconds, `--stop-timeout` and `stop_grace_period` | `8_000`, or raise it to 30 and set `25_000` |
| AWS Lambda             | It never stops the bus                               | Nothing                                     |

On Amazon SQS, keep it above `waitTimeSeconds`, 10 seconds by default. A receive request that's cut off can hide a message for one visibility timeout.

As the time runs out:

1. **Shortly before the end** (a fifth of the time, and 5 seconds at most), `ctx.signal` is aborted with `BusShuttingDown`, so that handlers can stop. A message that fails after this goes back to the queue at once. That isn't counted as a failed attempt, except on Amazon SQS and Azure Service Bus.
2. **At the end**, the bus stops waiting. It logs the ids of the messages it was still handling, `stop()` resolves, and `dispose()` closes the connections, within about a second. The process then ends, unless something of your own keeps it running, or [MongoDB doesn't answer](/persistence/mongodb#when-mongodb-doesn-t-answer-at-shutdown).
3. **After `dispose()`**, a handler that's still running can't save workflow state, send, or commit the [outbox](/guide/outbox)'s transaction, and its message is delivered again. If the bus had already begun to send what a handler buffered, it goes on, so an event isn't left half sent.

A handler that ignores `ctx.signal` and is still running at the end counts as a delivery that never finished. After 10 in a row, such as at 10 deployments, its message is [dead-lettered](/guide/recoverability#messages-that-never-finish).

What you do outside a handler has the same limit, once the bus was told to stop:

- **A send** rejects with `SendTimedOutAtShutdown` if the broker, or the database for a [delayed](/guide/delayed-delivery) one, doesn't confirm it in time. It may still arrive.
- **A `transaction()`** rejects with `ShutdownTimeoutPassed` if its work doesn't end in time, and nothing it did is kept. If it was already being committed, it rejects with `TransactionOutcomeUnknown`: it may have been kept, so look before you run it again.

If you stop the bus only to pause it, time that failed sends used up comes back as it goes by. What `stop()` used up doesn't, until you call `start()`. If that was all of it, such as when a handler didn't end in time, what you send while the bus is stopped has about 1 second to be confirmed.

### Stopping a handler early

Pass `ctx.signal` to what takes long. Most clients take one, such as `fetch()` and the timers of `node:timers/promises`:

<<< @/snippets/shutdown-deadline.ts#signal

It's the same signal that says a message [can't be held any longer](/guide/long-running-processes#how-long-a-handler-can-take). Its `reason` tells which it was. `signal` is optional in the type, so that a context you made yourself still compiles, which is what `?? null` is for. The bus and `handlerContext()` always set it.

## What `dispose()` waits for

Without `withShutdownTimeout()`, there's a limit to how long the bus waits for the broker, but not for your code.

`dispose()` can be called at any time, including while the bus is connecting, starting or stopping. The bus stops receiving, then waits for:

1. **Your code that has begun**, for as long as it takes: handlers, middleware and the work you pass to `transaction()`, including for messages it has already received. Nothing is closed before then. So that it finishes in time, give the process longer to end than your slowest handler takes.
2. **The broker and database**, for 25 seconds from when none of that code is running. If they don't answer by then, the bus closes its connections anyway, so that the process can exit. It logs an error with the ids of the messages it was still settling, which are delivered again.

It doesn't wait for a `transaction()` that you call after `dispose()`, so stop taking requests first.

Raise the time your platform gives the process if your handlers can take longer, and [the deadline](#giving-it-a-deadline) with it.

::: warning
Code that never finishes holds up `dispose()` for good, unless there's a [deadline](#giving-it-a-deadline). That includes a handler that waits for an API or database that doesn't answer, even through the bus' own transaction (`postgresTransaction(ctx)`), and middleware that sends a message while the broker doesn't answer, so give those calls a timeout.

For the same reason, don't await `dispose()`, or `stop()` and then `start()`, inside a handler or middleware: each would wait for the other.
:::

A bus can't be used again once it's disposed. To pause it instead, call `bus.stop()` and later `bus.start()`. You don't have to wait for one before calling the other: the bus finishes stopping before it starts. `stop()` waits for the same things, but closes nothing: if the broker or database doesn't answer in time, it logs an error and resolves while the bus is still stopping. You can call it on a bus that's already stopping or stopped, such as after a signal.

To shut down on other signals as well, pass all the signals the bus should listen for. They replace the defaults:

<<< @/snippets/shutting-down.ts#signals

## See also

- [Middleware](/guide/middleware), to run code around every message the bus handles
- [Long tasks](/guide/long-running-processes), for work that takes longer than a shutdown can wait
- [`BusInstance`](/api/bus-core/classes/BusInstance) in the API reference
