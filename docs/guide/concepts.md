---
title: Concepts
titleTemplate: ':title of messaging between services | @node-ts/bus'
description: Messaging in five minutes, with one example. Commands and events, queues and topics, at-least-once delivery, idempotent handlers, workflows and the outbox.
---

# Concepts

This page explains the ideas behind a message bus, for someone who hasn't used one. It takes about five minutes, and each section links to the page with the details.

One example runs through it. A customer buys an item from an online store. The **store** takes the order, **fulfilment** gets the item to the customer, **shipping** books the courier, and **loyalty** gives the customer points. Each is a service of its own.

The store could call the other three over HTTP. But then a purchase fails whenever one of them is down, and the store changes each time another service wants to know about purchases. With messages, the store says what happened, and each of the others handles it when it can.

## Commands and events

A message is a small piece of data that one service passes to others. There are two kinds:

- A **command** asks for something to be done, such as `ShipItem`. One service handles it.
- An **event** says that something has happened, such as `ItemPurchased`. Any number of services handle it, or none.

<<< @/snippets/concepts.ts#send-and-publish

The difference is who knows about whom. Fulfilment knows it needs an item shipped, so it sends a command. The store doesn't know that loyalty exists, so it publishes an event.

A **handler** is a function that's called with each message of one type. More in [Messages and handlers](/guide/messages).

## Queues and topics

Messages wait in a **queue** until they're handled. Each service has one of its own, and a queue with the handlers that read it is called an **endpoint**. A service is usually one endpoint, so when shipping is down, its messages wait for it, and nobody else notices.

A sender doesn't put a message in a queue itself. It sends it to the message's **topic**, which puts a copy in the queue of each service that handles that message.

<Diagram src="/diagrams/queues-and-topics.svg" alt="The store publishes ItemPurchased to its topic, which copies it to the fulfilment and loyalty queues. Fulfilment sends ShipItem to its topic, which passes it to the shipping queue, read by two instances of shipping." caption="Two services get a copy of the event. Two instances of shipping share a queue, so one of them gets the command" />

To handle more messages, run more instances of a service. They share its queue, and each message goes to one of them.

A process that only sends messages, such as a web server, needs no queue. That's a **send-only** bus, built with `asSendOnly()` and never started.

The queues and topics belong to a message broker, such as RabbitMQ or Amazon SQS with SNS, or are kept in Postgres, Redis or NATS. The bus calls this the **transport**, and your handlers are the same on all of them. More in [Transports](/transports).

## At-least-once delivery

A message is deleted from its queue once its handler has finished. If the handler throws, the message is [retried](/guide/recoverability) after a delay, and moved to a **dead letter queue**, where failed messages are kept for someone to look at, if it keeps failing. If the process crashes, the message is still in the queue, and another instance gets it.

So a message in a queue isn't lost, but it can be handled **more than once**. Say shipping books the courier, and crashes before the message is deleted. The queue can't know that the work was done, so it delivers `ShipItem` again, and the customer is sent two items.

Handlers therefore need to be **idempotent**: handling a message twice has the same result as handling it once. Often that means doing the work under a key that stays the same:

<<< @/snippets/concepts.ts#idempotent-handler

Some work is idempotent already, such as setting an order's status to `shipped`. More in [Message ids and idempotent handlers](/guide/message-attributes/message-id).

## Workflows

Fulfilling a purchase takes several steps: ship the item, wait for it to be shipped, then email a receipt. That can take days, so a function can't just wait for it, and a restart must not forget it.

A **workflow** is a set of handlers that share saved state. There's one instance of it for each purchase. Each message moves its instance on a step: the handler reads the state, sends the next command, and returns what changed.

<<< @/snippets/workflows/fulfilment-workflow.ts

Between the steps nothing is running. The state is in a database, called the **persistence**, so any instance of fulfilment can take the next step. This pattern is also called a saga or a process manager. More in [Workflows](/guide/workflows).

## The outbox

The store does two things for a purchase: it saves it in its database, and publishes `ItemPurchased`. If it crashes between the two, the purchase is saved and nobody ships the item. Publishing first is no better, since the purchase may then fail to save.

An **outbox** solves this by saving the message in the same database transaction as the data. Both are kept, or neither is. The message is sent after the commit, and if that fails, it's sent later.

<<< @/snippets/outbox.ts#transaction

Any started instance of a service does that, and sends [delayed messages](/guide/delayed-delivery) when they're due. A **scheduler** is a bus that does nothing else, for when no instance is always running, such as on AWS Lambda.

With `withOutbox()`, handlers get this too. It also keeps an **inbox**: the ids of the messages that each service has handled, saved in the same transaction. A second copy of a message is then skipped, so the data a handler writes in the transaction is written once. Calls to other systems, such as the courier's, aren't part of the transaction, so they still need a key.

More in [Transactional outbox](/guide/outbox).

## Do I need a broker?

If the outbox and inbox are in a database, why not keep the queues there as well? You can, and which is better depends on who owns the database.

- **There's one service, or your services share a database.** The [Postgres transport](/transports/postgres) needs no broker. Each message costs the database a few queries, and throughput is lower than a broker's.
- **Each service has a database of its own.** Use a broker, which carries messages between services without them sharing a database. It also delivers across accounts and teams, can scale services on the length of their queue, and comes with tools for dead letters. The outbox and inbox stay small: a message is deleted from the outbox once it's sent, and the inbox only keeps ids, for 7 days.

The choice doesn't change the guarantees. The Postgres transport [doesn't join your handler's transaction](https://github.com/node-ts/bus/issues/343), even on the same database, so messages are delivered at least once there too, and `withOutbox()` does the same job on every transport.

Many handlers don't need the outbox. When losing a message in a crash is acceptable and handlers are idempotent, leave it out. Turn it on where a lost or repeated message is costly, such as for payments.

## See also

- [Tutorial](/tutorial), to build a system of three services
- [Handling messages](/getting-started/handling-messages), to write your first handler
- [Comparison](/guide/comparison), for other libraries and when they're the better choice
- [Coming from NServiceBus or MassTransit](/guide/nservicebus-masstransit), if you know these ideas by other names
