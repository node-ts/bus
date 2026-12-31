---
title: Commands
description: Declare, send and handle commands, which instruct a single service to do some work.
---

# Commands

A command is a message that instructs a service to do some work. It could be a technical instruction, such as `BackupDatabase`, or modelled on your business, such as `PlaceOrder` or `ShipPackage`. This page covers declaring, sending and handling commands.

::: tip
Name commands in plain English, as an instruction. It makes it clear what will happen when the command is handled.
:::

## Declaring a command

Declare a command with `defineCommand`. Its name comes first, and the type of its fields second:

<<< @/snippets/messages/charge-credit-card.ts

This returns a function that creates the command from its fields. [Declaring messages](/guide/messages#declaring-messages) covers the name and the version, and [commands that are classes](/guide/messages#as-a-class).

## Sending a command

A command is handled by a single service, unlike an event, which can have many subscribers. The service usually handles the command, and then publishes an [event](/guide/messages/events) to say it's done. Send a command with `send()`, optionally with [attributes](/guide/message-attributes):

<<< @/snippets/commands.ts#send

Sending a command that has no handler is allowed, and `send()` resolves. On RabbitMQ, a command that no queue is bound for is dropped without a warning, and if its exchange doesn't exist either, `send()` rejects with `ResourcesNotProvisioned`. Redis and PostgreSQL drop a command that no service subscribes to, and log a warning. NATS drops it too, but doesn't say so, so nothing is logged. So [provision](/guide/provisioning) the service that handles a command before you send it.

::: warning Only one service should handle a command
Nothing enforces it: a command reaches **every** service that handles it, and each of them does the work. So don't give two services a handler for the same command. A service that no longer handles one still gets it until you [remove its subscription](/guide/recoverability#leftover-subscriptions). Several instances of one service share a queue, so only one of them gets each command.
:::

## Handling a command

Commands are handled by a function declared with `handlerFor`, or a class that implements `Handler`. Both get the message, its attributes and a [`HandlerContext`](/api/bus-core/interfaces/HandlerContext). Events published through the context are held until the handler resolves, and dropped if it throws, so a failed command doesn't announce that it succeeded.

::: code-group

<<< @/snippets/commands.ts#function-handler [Function]

<<< @/snippets/commands.ts#class-handler [Class]

:::

Register the handler with the bus configuration, then start the bus to begin handling messages:

<<< @/snippets/commands.ts#register

## See also

- [Events](/guide/messages/events)
- [Retries and dead letters](/guide/recoverability), for what happens when a handler throws
- [Dependency injection](/guide/dependency-injection), for class handlers with dependencies
