---
title: Messages and handlers
description: Declare commands and events in TypeScript with defineCommand and defineEvent, or as classes, and handle them with plain functions.
---

# Messages and handlers

Messages are small pieces of data passed between services. A message is either an instruction to do something, or a report that something has happened. This page covers the kinds of message, how to declare them, and what applies to every handler.

A message is sent or published by one service and received by any number of others, depending on its kind:

<FeatureGrid>
  <Card title="Commands" link="/guide/messages/commands">An instruction to do work, such as <code>ChargeCreditCard</code>. Sent, and handled by one service.</Card>
  <Card title="Events" link="/guide/messages/events">A fact about something that happened, such as <code>CreditCardCharged</code>. Published to every subscriber.</Card>
  <Card title="Messages from other systems" link="/guide/messages/system-messages">Such as S3 notifications, which don't follow the bus' conventions.</Card>
</FeatureGrid>

## Declaring messages

Declare a message with `defineCommand` or `defineEvent`, from `@node-ts/bus-messages`. Give its name first and the type of its fields second:

<<< @/snippets/declaring-messages.ts#define

- The bus routes messages by their **name**, so make it unique, in a namespace style such as `my-app/accounts/refund-payment`. It's the definition's `NAME`, and the `$name` of each message.
- The **version** is a number for people and your own handlers. The bus sends it as `$version` and never reads it. [Changing a message](/guide/messages/changing-a-message) says when to increase it, and why a change that breaks others needs a new message instead.

The name and the fields are in separate brackets so that TypeScript can work out the name's type by itself. The second pair stays empty, unless you give it a [schema](#with-a-schema). For a message without fields, leave out the type: `defineCommand('my-app/orders/payment-overdue')()`.

The definition is a function that creates the message from its fields. Pass it to `handlerFor` to handle the message:

<<< @/snippets/declaring-messages.ts#use

Messages are plain objects, both when they're created and when they're received.

::: tip
Declare your messages in a package of their own that the services which send and receive them share. [Splitting a system into services](/guide/splitting-a-system#where-the-messages-live) covers who owns which. Generate their message types in that package, and export them from its entry, so every service can pass them to its bus.
:::

### With a schema

`defineCommand` and `defineEvent` also take a schema from Zod, Valibot, ArkType or another library that implements Standard Schema. The bus then checks the message when it's created and when it's received. See [Message schemas](/guide/messages/schemas).

### As a class

Choose a class when a message needs methods or getters of its own, or `instanceof`. It extends `Command` or `Event`, and works anywhere a definition does. Both can be mixed, and look the same on the wire.

Classes are fully supported, and those you have need no changes: a constructor with a parameter for each field works too. In a new class with more than one field, take them as one object, so that each is named where the message is created:

<<< @/snippets/declaring-messages.ts#class

The bus reads the static `NAME` without constructing the class. A subclass needs its own `NAME`, or the bus rejects it.

`NAME` and `$name` are `readonly` so that each message's name is part of its type. TypeScript then keeps messages apart in a list of handlers, even when one has every field of another, so [the check for fields that JSON can't restore](/guide/serializers#when-you-need-message-types) sees them all. In a message that others extend, type them as `string`, as in `static readonly NAME: string = '...'`, so a subclass can have a name of its own.

Handlers are subscribed to `NAME`, and messages are sent under their `$name`, so a message whose class has a different `NAME` would never reach its handlers. Sending, publishing or replying with one throws `MessageNameMismatch`. If a handler sent it, the message being handled goes to the [dead letter queue](/guide/recoverability#the-default-policy).

::: warning Constructors aren't run on receipt
A received message is created from its class' prototype, and its fields are copied onto it. Don't rely on constructor logic or field initializers in message classes: a field missing from the payload stays `undefined`.
:::

## Handling messages

A handler is a function declared with `handlerFor`, or a class that implements `Handler`. [Commands](/guide/messages/commands#handling-a-command) and [events](/guide/messages/events#handling-an-event) are handled the same way. When every handler of a message has resolved, it's deleted from the queue. If one throws, it's [retried](/guide/recoverability).

**One message at a time.** To handle more, pass a positive integer to `withConcurrency()`. Anything else throws `ConcurrencyInvalid`, such as the `NaN` that `Number()` returns for an environment variable that isn't set. See [Concurrency and instances](/guide/scaling-and-monitoring#concurrency-and-instances) for what to set it to.

**A class handler is constructed for each message.** Without a [container](/guide/dependency-injection), its constructor can't take arguments. Declare `handle` as a method, not as a property holding an arrow function: the bus reads it from the class without constructing it, and `withHandler()` throws `HandlerNotRecognized` for a class without one.

## See also

- [Concepts](/guide/concepts), for how messages, queues and workflows fit together
- [Message attributes](/guide/message-attributes), for metadata that travels with a message
- [Dates and classes in messages](/guide/serializers), for how Dates and classes in messages are restored
- [`defineCommand`](/api/bus-messages/functions/defineCommand) and [`Command`](/api/bus-messages/classes/Command) in the API reference
