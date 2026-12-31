---
title: 1. A first message
description: Set up a TypeScript workspace for several services, declare a command and an event, and handle the command in memory.
---

# 1. A first message

Sales takes orders. On this page it handles its first one: you'll set up the project, declare two messages, write a handler, and run it in memory, without a broker.

## Set up the project

The project is an npm workspace, with a folder for each service and one for the messages they share. Create an empty folder for it, and open a terminal there:

```sh
mkdir -p messages/src sales/src
```

Add these three files to the folder. The tab above each file is its path:

::: code-group

<<< @/../examples/order-fulfilment/package.json [package.json]

<<< @/../examples/order-fulfilment/tsconfig.base.json [tsconfig.base.json]

<<< @/../examples/order-fulfilment/.gitignore{sh} [.gitignore]

:::

`package.json` already names the folders and scripts of the later pages. npm skips the ones that aren't there yet.

## Declare the messages

There are two kinds of message. A **command**, such as `PlaceOrder`, asks a service to do something. An **event**, such as `OrderPlaced`, says that something happened. The bus delivers a message by its name, such as `sales/place-order`, so each message has a different one. `defineCommand` and `defineEvent` take that name, then the type of the message's fields, and end with `()`. You get a function that creates the message, such as `PlaceOrder({ orderId, item, amount })`.

::: code-group

<<< @/../examples/order-fulfilment/messages/src/sales.ts [messages/src/sales.ts]

<<< @/tutorial/steps/first-message/messages/src/index.ts [messages/src/index.ts]

<<< @/../examples/order-fulfilment/messages/package.json [messages/package.json]

<<< @/../examples/order-fulfilment/messages/tsconfig.json [messages/tsconfig.json]

:::

They're in a package of their own, `@shop/messages`, because the services that send a message and those that handle it both need its definition. The file is named after the service that owns the messages in it.

Imports end in `.js`, although the files are TypeScript, because that's what Node.js loads once they're compiled.

## Handle the command

A handler is a function that's called with each message of one type. This one takes the order, and tells whoever wants to know:

::: code-group

<<< @/../examples/order-fulfilment/sales/src/place-order-handler.ts [sales/src/place-order-handler.ts]

<<< @/tutorial/steps/first-message/sales/src/bus.ts [sales/src/bus.ts]

<<< @/tutorial/steps/first-message/sales/src/index.ts [sales/src/index.ts]

<<< @/tutorial/steps/first-message/sales/package.json [sales/package.json]

<<< @/../examples/order-fulfilment/sales/tsconfig.json [sales/tsconfig.json]

:::

`ctx` belongs to the message that's being handled. What you send or publish with it only leaves once the handler has succeeded.

`bus.ts` says what the bus does, and `index.ts` runs it. Nothing says which broker to use yet, so the bus keeps its messages in memory. For now, `index.ts` also sends the order itself.

## Run it

```sh
npm install
```

Your editor may not find `@shop/messages` until you've also started Sales once, since that compiles it.

Then start Sales. This compiles it first:

::: code-group

```sh [Sales]
npm run dev -w sales
```

:::

::: code-group

```text [Sales]
Waiting for messages. Press Ctrl+C to stop.
Placed order-1 for a kettle
```

:::

`index.ts` sent the command, the bus put it in its queue, and the handler got it from there. `OrderPlaced` was published too, but nobody handles it yet. That's fine for an event.

Press Ctrl+C in the Sales terminal to stop it.

## Test the handler

A handler is a plain function, so a test calls it with a fake context. It needs no bus and no broker:

::: code-group

<<< @/../examples/order-fulfilment/sales/src/place-order-handler.test.ts [sales/src/place-order-handler.test.ts]

:::

```sh
npm test
```

```text
✔ publishes that the order is placed …
```

## What you have

Sales handles a command and publishes an event. But the queue is in its memory: stop Sales, and the orders in it are gone. Other services can't send it any either. The [next page](/tutorial/broker-and-database) fixes both.

## See also

- [Messages and handlers](/guide/messages)
- [Testing](/guide/testing)
