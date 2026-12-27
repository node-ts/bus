---
title: Shutting down cleanly
description: Let the bus finish the messages it's handling before your application exits.
next:
  text: Messages
  link: /guide/messages
---

# Shutting down cleanly

An application should finish the messages it has read from the queue, and read no more, before it exits. That happens when you press Ctrl+C, when a process manager sends a signal such as `kill -INT 1234`, or when the pod, container or host it runs on is stopping. This page covers what the bus does by default and how to take over shutdown yourself.

## The default

A bus that handles messages listens for `SIGINT` and `SIGTERM`, and stops when it receives one: it stops reading from the queue and waits for the handlers that are running to finish. The process then exits once nothing else keeps it running, such as an open connection to the transport.

## Disposing the bus yourself

To close the transport and persistence connections too, so the process exits, listen for the signals yourself and call `bus.dispose()`. Pass `withInterruptSignals([])` so the bus doesn't also listen for them. Hosts that own shutdown, such as NestJS or AWS Lambda, need this too.

<<< @/snippets/shutting-down.ts#dispose

`dispose()` can be called at any time, including while the bus is connecting, starting or stopping. The bus stops receiving, then waits for:

1. **Your code that has begun**, for as long as it takes: handlers, middleware and the work you pass to `transaction()`, including for messages it has already received. Nothing is closed before then. So that it finishes in time, give the process longer to end than your slowest handler takes.
2. **The broker and database**, for 25 seconds from when none of that code is running. If they don't answer by then, the bus closes its connections anyway, so that the process can exit. It logs an error with the ids of the messages it was still settling, which are delivered again.

It doesn't wait for a `transaction()` that you call after `dispose()`, so stop taking requests first.

Kubernetes ends a pod after 30 seconds by default. Raise `terminationGracePeriodSeconds` if a handler can take more than a few seconds.

::: warning
Code that never finishes holds up `dispose()` for good. That includes a handler that waits for an API or database that doesn't answer, even through the bus' own transaction (`postgresTransaction(ctx)`), and middleware that sends a message while the broker doesn't answer, so give those calls a timeout.

For the same reason, don't await `dispose()`, or `stop()` and then `start()`, inside a handler or middleware: each would wait for the other. The bus also can't close a connection pool or client that you made and passed to a transport or persistence.
:::

A bus can't be used again once it's disposed. To pause it instead, call `bus.stop()` and later `bus.start()`. You don't have to wait for one before calling the other: the bus finishes stopping before it starts. `stop()` waits for the same things, but closes nothing: if the broker or database doesn't answer in time, it logs an error and resolves while the bus is still stopping.

To stop on other signals as well, pass all the signals the bus should listen for. They replace the defaults:

<<< @/snippets/shutting-down.ts#signals

Send-only buses never listen for signals.

## See also

- [Middleware](/guide/middleware), to run code around every message the bus handles
- [Long running processes](/guide/long-running-processes), for work that takes longer than a shutdown can wait
- [`BusInstance`](/api/bus-core/classes/BusInstance) in the API reference
