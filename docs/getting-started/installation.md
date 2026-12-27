---
title: Installation
description: Install @node-ts/bus and start a bus that runs in memory.
---

# Installation

This page installs the bus, and starts one that runs entirely in memory. Start here when adding **@node-ts/bus** to an application.

**@node-ts/bus** needs Node.js 24 or later.

<Steps>

1. **Install the packages**

   `@node-ts/bus-core` is the bus, and `@node-ts/bus-messages` has the base classes for your messages.

   ::: code-group

   ```sh [npm]
   npm i @node-ts/bus-core @node-ts/bus-messages
   ```

   ```sh [pnpm]
   pnpm add @node-ts/bus-core @node-ts/bus-messages
   ```

   ```sh [yarn]
   yarn add @node-ts/bus-core @node-ts/bus-messages
   ```

   :::

2. **Configure and start the bus**

   Configure the bus when your application starts, then build, initialize and start it.

   <<< @/snippets/installation.ts

</Steps>

This bus uses an in-memory queue, so it can only receive messages that it sends itself, and loses them when the process stops. That's useful for development and tests. In production, [configure a transport](/transports) so that your application can be distributed and survive restarts.

## Messages with Dates and classes

Messages travel as JSON, so strings, numbers, booleans, and plain objects and arrays of them need nothing more. For a field that JSON can't restore, such as a `Date`, [generate message types](/guide/serializers#when-you-need-message-types) and pass them to the bus. You don't have to remember which fields need them: registering a handler for such a message doesn't compile without them, and the error names the field.

::: tip Plain JavaScript
Without TypeScript nothing is checked, so a `Date` arrives as an ISO string. Use strings for dates, and plain objects.
:::

## See also

- [Handling messages](/getting-started/handling-messages), to receive your first message
- [Serializers](/guide/serializers), for messages with Dates, Maps and classes
- [Transports](/transports), to run on RabbitMQ, Amazon SQS or Azure Service Bus
