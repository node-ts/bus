---
title: Handling messages
description: Declare a message in TypeScript, handle it with a plain function, send it, and test the handler without a broker.
---

# Handling messages

This page declares a command, writes a handler for it, registers the handler with the bus and sends the command. It uses a hotel booking application, where a `ReserveRoom` command reserves a room and publishes `RoomReserved` once it's done.

The files go in the project from [Installation](/getting-started/installation). Relative imports end in `.js`, although the files are TypeScript, because that's what Node.js loads once they're compiled.

<Steps>

1. **Declare the messages**

   `defineCommand` and `defineEvent` take the name that the bus routes the message by, then the type of its fields between `<` and `>`. End with empty brackets: a [schema](/guide/messages/schemas) goes inside them, instead of the type. You get a function that creates the message. In `src/messages/reserve-room.ts`:

   <<< @/snippets/messages/reserve-room.ts

2. **Write a handler**

   The work itself belongs in a service of your own. In `src/services/reservation-service.ts`:

   <<< @/snippets/services/reservation-service.ts

   `handlerFor` declares a function that handles one type of message. It's called with the message, its attributes and a [`HandlerContext`](/api/bus-core/interfaces/HandlerContext), which sends, publishes and [replies](/guide/workflows/request-reply) through the bus that received the message. In `src/handlers/reserve-room-handler.ts`:

   <<< @/snippets/handlers/reserve-room-handler.ts

   ::: tip
   Keep handlers thin and delegate the work to your own services. That keeps the messaging concerns of your application apart from the work it does.
   :::

3. **Register the handler and send the command**

   Replace `src/index.ts` with:

   <<< @/snippets/handling-messages.ts

4. **Run it**

   ```sh
   npx tsc
   node dist/index.js
   ```

   It prints `Reserved room 63a65cf0-… for booking 12b85a56-…`, and waits for more messages until you press Ctrl+C.

</Steps>

A handler's return value is ignored, and a promise it returns is awaited, so `handlerFor(ReserveRoom, command => repository.save(command))` is fine. When the handler resolves, the message is deleted from the queue, and `RoomReserved` is published. If it throws, `RoomReserved` is dropped and the message goes back on the queue to be retried, as described in [Retries and dead letters](/guide/recoverability).

<Diagram src="/diagrams/message-flow.svg" alt="A message is sent to the transport's queue, read by the bus and dispatched to its handlers. A handled message is deleted. A failed one is returned to the queue after a delay, and goes to the dead letter queue once it's out of attempts." caption="What happens to a message" />

## Putting it on a broker

So far the queue is in memory, so it's lost when the process stops, and no other service can send to it. A transport puts it on a broker, and the message and its handler stay as they are. With RabbitMQ, start one in Docker and install its transport:

```sh
docker run -d --name reservations-rabbitmq -p 5672:5672 rabbitmq:4.3
npm i @node-ts/bus-rabbitmq
```

Then, in `src/index.ts`, import the transport and give it to the bus where it's configured. Keep the import of `ReserveRoom`, and the rest of the file:

<<< @/snippets/handling-messages-rabbitmq.ts#transport

RabbitMQ takes a few seconds to start. After that, run the service as before, and it prints the same line, with a message that went through the broker.

In production, leave `withAutoProvision()` out and create the queue when you [deploy](/guide/deploying). [Transports](/transports) lists the other brokers, and the [tutorial](/tutorial) goes on from here to a database and more services.

## Testing a handler

A handler is a plain function, and `HandlerContext` is an interface, so a test can call the handler with a fake context. `handlerContext()` makes one that records what the handler sends and publishes, and `messageAttributes()` from `@node-ts/bus-messages` fills in empty attributes. In `src/reserve-room-handler.test.ts`:

<<< @/snippets/testing-handlers.ts

This one needs no test runner: after `npx tsc`, `node dist/reserve-room-handler.test.js` exits without an error.

To test a handler that reads attributes, pass them to `messageAttributes()`, such as `messageAttributes({ attributes: { tenantId: 'tenant-a' } })`. When the attributes type has a required key, such as `messageAttributes<{ tenantId: string }>()`, that map has to be given.

## See also

- [Tutorial](/tutorial), to build a system of three services on a broker and a database
- [Transports](/transports), to choose a broker
- [Creating a service with create-bus-app](/getting-started/create-app), to start with a service that's on a broker and a database already
- [Messages and handlers](/guide/messages), for commands, events and how to declare them
- [Testing](/guide/testing), for class handlers, workflows and integration tests
- [Message attributes](/guide/message-attributes), for the metadata that travels with a message
- [Shutting down cleanly](/getting-started/shutting-down)
