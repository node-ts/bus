---
title: Splitting a system into services
description: Decide which service owns each message, where shared message classes live and how to change them, and give each endpoint its own queue and deployment.
---

# Splitting a system into services

A system on the bus is a number of services that only know each other's messages. This page covers how to divide the work between them, which service owns which message, where the message classes live, and what to deploy. The examples are from the shop of the [tutorial](/tutorial), which you can [run](https://github.com/node-ts/bus/tree/master/examples/order-fulfilment).

<Diagram src="/diagrams/order-fulfilment.svg" alt="Sales publishes OrderPlaced, which Shipping handles. Shipping sends RequestPayment and RefundPayment to Billing. Billing publishes PaymentReceived, which Shipping and Sales handle. Shipping publishes OrderShipped or OrderCancelled, which Sales handles." />

## Where to divide it

Give each service one part of the business, with the data and the rules of that part. Billing knows what a payment is and when it can be refunded, and nobody else does.

- **What has to change together stays together.** A database transaction doesn't span services. If two things may never disagree, not even for a second, they belong in one service.
- **A service doesn't read another's tables.** If Shipping needs an address, the message it handles has it, or Shipping keeps a copy that it updates from events. Then Sales can change its tables without asking.
- **Avoid services that can't do anything alone.** If one asks another a question for every message it handles, they're really one service. So are services named after a layer or a table, such as "database service" or "customer service" that only stores customers.

Start with few services. Dividing one later is easier than joining two that have their own data.

## Who owns a message

Each message is owned by one service, which decides on its name and its fields:

|                                     | Owned by                      | Because                                                        | In the shop                                                     |
| ----------------------------------- | ----------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------- |
| [Command](/guide/messages/commands) | The service that handles it   | It decides what it can be asked to do. Any service may send it | Billing owns `RequestPayment`, which Shipping sends             |
| [Event](/guide/messages/events)     | The service that publishes it | It decides what it tells. Any service may handle it            | Billing owns `PaymentReceived`, which Shipping and Sales handle |

Start the message's name with its owner, such as `billing/request-payment`. That makes it unique, and tells a reader of a log or a queue where to look.

To choose between the two, ask who should know about whom. An event suits a service that shouldn't have to know what happens next: Sales publishes `OrderPlaced`, and doesn't change when another service starts to handle it. A command suits a service that depends on the work being done: Shipping can't go on without the payment, so it asks for it.

**A process over several services** belongs to the one that decides how it ends. In the shop that's Shipping, whose [workflow](/guide/workflows) decides whether an order is shipped or cancelled. A message that only the workflow sends itself, such as a [timeout](/guide/workflows/timeouts), isn't shared.

## Where the messages live

The services that send a message and those that handle it need the same class, or a class or [definition](/guide/messages#without-a-class) with the same `NAME` and fields. Put them in a package of their own, with a file for each owner:

```
messages/src/
  billing.ts     RequestPayment, PaymentReceived, RefundPayment
  sales.ts       PlaceOrder, OrderPlaced
  shipping.ts    OrderShipped, OrderCancelled
```

- **In one repository**, make it a workspace package, as the shop does. Every service then has the same version.
- **In several repositories**, publish it to a private npm registry. Once different teams own the services, give each owner a package, such as `@shop/billing-messages`. A service then only depends on the messages it uses, and a change only concerns those who use it.

Keep everything else out of it: no handlers, no database types, no shared helpers. Every service that uses it has to keep up with what changes in it. If its messages have a `Date` or another field that JSON can't restore, [generate their types](/guide/serializers/message-types) in the package and export them too.

## Changing a message

Services are deployed at different times, and messages wait in queues, so old and new messages always meet old and new code. Two changes are safe:

- **Add an optional field.** Handlers that don't know it ignore it, and those that do have to cope without it. A [strict schema](/guide/messages/schemas) refuses it, so don't make them strict.
- **Add a message.** Deploy and provision the service that handles it first. A message that no service handles yet is dropped.

Anything else, such as renaming a field or changing what it means, is a new message with a new name:

1. The owner handles, or publishes, both the old and the new one.
2. The other services move to the new one, each when it suits them.
3. The owner removes the old one, once nobody uses it and none are left in a queue or a dead letter queue.

A [schema](/guide/messages/schemas) checks what arrives, which helps when you don't control every sender.

## One deployment for each endpoint

An **endpoint** is a queue and the handlers that read it: one `queueName`, one bus configuration. Deploy each as a unit of its own, such as a container image, that you can release, scale and stop without the others. It has its own:

- **[queue and dead letter queue](/guide/scaling-and-monitoring#naming-queues)**, so that its failures are its own
- **database, or schema**, for its data, its workflows and its outbox
- **[provisioning](/guide/provisioning)**, run before each release
- **number of instances and concurrency**

Usually a service is one endpoint. Two reasons to give it another:

- **Some messages hold up others.** If a report takes minutes and a payment milliseconds, give the reports a queue and a process of their own. Both can come from the same code and database.
- **A website sends messages.** Its process has a bus with [`asSendOnly()`](/guide/provisioning) and no handlers, so it needs no queue. The handlers run elsewhere, so a deployment of the site doesn't interrupt them, nor do they slow it down.

To save on processes, one can also run [several buses](/guide/multiple-buses), each with its own queue. They're then deployed and scaled together.

## See also

- [Tutorial](/tutorial), which builds the shop
- [Concepts](/guide/concepts)
- [Monitoring and scaling](/guide/scaling-and-monitoring), for running each endpoint
