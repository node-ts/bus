---
title: Distributed services
description: Split an application into message-driven services, with clear message ownership, shared message definitions and one deployment per endpoint.
---

# Distributed services

A message-driven solution is a set of services that exchange commands and events through a broker. This page covers how to divide the work between them: which service owns each message, where the message definitions live, and how the services are deployed and provisioned.

## One endpoint per service

Each endpoint is one bus with one queue and one deployment. A service that handles `ReserveRoom` and subscribes to `RoomReserved` has a queue of its own, and its own dead letter queue. To handle more load, run more instances of the same deployment against the same queue; each message is handled by one instance.

A service can send and handle messages, or only send them. A web API that accepts requests and sends commands is a send-only bus with `asSendOnly()`, so it has no queue of its own. A worker that handles commands and publishes events is a started bus. Keep the two in separate deployments when they scale or fail independently. To run more than one bus in one process, give each its own transport and handlers; see [Several buses](/guide/multiple-buses).

One queue per service means a failure in one service doesn't stop another from reading its messages. The bus retries a failed message in the queue of the service whose handler failed, and moves it to that service's dead letter queue once it's out of attempts.

## Who owns a message

A command has one owning service, the one that handles it. A command's name should say what the receiver should do, such as `billing/charge-payment`, and only that service's queue receives it. Two services handling the same command would each do part of the work without knowing about the other.

An event has one publishing service and any number of subscribers. The publishing service owns the event's name and its fields, such as `sales/order-placed`. Services subscribe to the events they care about, and publishing doesn't wait for them. An event with no subscribers is still published successfully, which lets a new service start subscribing without changing the publisher.

A process that spans services belongs to one of them as a [workflow](/guide/workflows), usually the service that starts it. The workflow sends commands to the other services and reacts to the events they publish. For example, in order fulfilment:

- **Sales** handles `PlaceOrder`, publishes `OrderPlaced`, and owns the `OrderFulfilment` workflow, which sends `ChargePayment` and then `ShipOrder`.
- **Billing** handles `ChargePayment` and publishes `PaymentCharged` or `PaymentFailed`.
- **Shipping** handles `ShipOrder` and publishes `OrderShipped`.

The workflow's state is stored in Sales' persistence. Billing and Shipping don't need to know that a workflow is coordinating them; they handle a command and publish what happened. Other services can subscribe to those events without Sales knowing.

Messages carry their own data, not references to another service's database. If a field is needed to handle a message or restore workflow state, put it in the message.

## A shared messages package

Keep message classes and definitions in a package of their own, such as `@acme/messages`, shared by the services that send or handle them. It holds the contract: message names, fields, and any shared attributes types. It doesn't hold handlers, services, repositories or workflow state, which belong to the service that owns them.

Each service imports the same class or definition, so a change to a message is made once. Publish a new version of the package when a message changes, and deploy services that can handle both the old and new shape before removing the old fields. A new required field is a breaking change for every publisher and subscriber of that message.

Each service registers the messages it handles with its bus, and passes the messages it sends with `withSentMessages()`. When a service handles messages with a field JSON can't restore, such as a `Date`, it generates [message types](/guide/serializers/message-types) for its own messages and workflow states.

## Provisioning and deployment

Each service is deployed once, with its own configuration. It needs:

- a queue and dead letter queue name unique to the service
- its transport and persistence connection settings, from environment variables or its secret store
- a `bus-configuration.ts` exporting the same bus configuration for `bus provision` and for the service's own `build()`

Run `bus provision` with that service's configuration before deploying a new version. It creates the exchanges or topics, the service's queue, its dead letter queue and its bindings or subscriptions for the messages it handles and sends. Don't share a dead letter queue between services: each needs to see its own failures. Runtime credentials only need access to the service's own queue, dead letter queue and the exchanges or topics of the messages it uses. See [Provisioning](/guide/provisioning) for the commands, permissions and pruning.

A service doesn't need another service's address to send it a message: it sends to the broker, and the broker routes the message to every queue bound to it. That's why services can start, stop and move independently. Give each service its own database schema or database for its workflow state, or a shared persistence if they're designed to share state, rather than reaching into another service's tables.

## Reliability between services

The bus delivers messages at least once, so a handler can see the same message more than once after a retry, a reconnect or a broker redelivery. Make handlers idempotent, for example by checking whether a booking or order was already processed, or use the [transactional outbox](/guide/outbox)'s inbox to skip copies.

When a handler writes to your own database and sends or publishes messages, use the [transactional outbox](/guide/outbox) so the write and the outgoing messages commit together. Otherwise a crash between them can lose the message or send it twice. The [correlation id](/guide/message-attributes/correlation-id) follows a message through every service it causes, which makes a single request easy to trace across logs.

## See also

- [Transports](/transports) and [Persistence](/persistence), for the adapters each service uses
- [Broker and database](/getting-started/broker-and-database), for running a service on RabbitMQ and Postgres
- [Provisioning](/guide/provisioning), for `bus provision` and runtime permissions
- [Workflows](/guide/workflows), for coordinating a process across services
- [Recoverability](/guide/recoverability), for retries and dead letters in each service
- [Transactional outbox](/guide/outbox), for atomic database writes and messages
