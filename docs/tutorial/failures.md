---
title: 4. When things fail
description: See a failed message retried until it succeeds, moved to the dead letter queue when it doesn't, and replayed from there with a RabbitMQ shovel.
---

# 4. When things fail

Payment providers time out, databases restart, and code has bugs. On this page Billing calls a payment provider that fails, first once and then every time. You'll see the bus retry the message, set it aside when that doesn't help, and handle it after all once the problem is fixed.

## A provider that can fail

This stands in for a real payment provider. A setting makes it fail:

::: code-group

<<< @/../examples/order-fulfilment/billing/src/payment-provider.ts [billing/src/payment-provider.ts]

<<< @/../examples/order-fulfilment/billing/src/request-payment-handler.ts{3,8} [billing/src/request-payment-handler.ts]

<<< @/tutorial/steps/failures/billing/src/bus.ts{1,15-16} [billing/src/bus.ts]

:::

The handler does nothing about the failure: no `try`, no loop. When it throws, the bus takes over, and `withRecoverability()` says how often and how soon to try again.

## It fails once

Press Ctrl+C in the Billing terminal, and start it with a provider that fails the first call for each order:

::: code-group

```sh [Billing]
PAYMENT_PROVIDER=flaky npm run dev -w billing
```

:::

```sh
npm run order
```

::: code-group

```text [Billing]
@node-ts/bus-core:service-bus Message was unsuccessfully handled {
  messageName: 'billing/request-payment',
  failedAttempts: 1,
…
Charged $45.00 for order-…
```

:::

The error says which message failed, how often, and at the end of its `message`, why. Two seconds later the second attempt worked. Sales only sees that it's paid:

::: code-group

```text [Sales]
Placed order-… for a kettle
order-… is paid
```

:::

`PaymentReceived` was published once. The attempt that failed published nothing.

## It keeps failing

Press Ctrl+C in the Billing terminal again, and take the provider down:

::: code-group

```sh [Billing]
PAYMENT_PROVIDER=down npm run dev -w billing
```

:::

```sh
npm run order
```

Billing tries four times, and then gives up:

::: code-group

```text [Billing]
  failedAttempts: 4,
…
@node-ts/bus-core:service-bus Moving message to the dead letter queue {
  messageName: 'billing/request-payment',
…
      message: "The payment provider didn't answer",
```

:::

The message isn't lost. It's in Billing's **dead letter queue**, out of the way of the messages that can be handled:

```sh
docker compose exec rabbitmq rabbitmqctl -q list_queues name messages | grep dead-letter
```

```text
billing-dead-letter 1
sales-dead-letter 0
```

RabbitMQ updates these counts every few seconds, so look again if it still says 0.

To read it, open RabbitMQ's own page at `http://localhost:15672`, and log in as `guest` with the password `guest`. Under **Queues and Streams**, choose `billing-dead-letter`, and then **Get messages**. Its payload is the command. The `bus-failure` header has the error, with the line of your code that threw it.

::: tip
In production, alert on any message in a dead letter queue: each one is work that someone is waiting for. [Monitoring and scaling](/guide/scaling-and-monitoring#what-to-alert-on) has what else to watch.
:::

## Replay it

First fix the cause, or the message fails again. Here that's the provider. Press Ctrl+C in the Billing terminal, and start it as usual:

::: code-group

```sh [Billing]
npm run dev -w billing
```

:::

Then move the message back to Billing's queue. RabbitMQ does that with a **shovel**, a plugin that it has but doesn't turn on:

```sh
docker compose exec rabbitmq rabbitmq-plugins enable rabbitmq_shovel
docker compose exec rabbitmq rabbitmqctl set_parameter shovel replay '{
  "src-protocol": "amqp091",
  "src-uri": "amqp://",
  "src-predeclared": true,
  "src-queue": "billing-dead-letter",
  "src-delete-after": "queue-length",
  "dest-protocol": "amqp091",
  "dest-uri": "amqp://",
  "dest-predeclared": true,
  "dest-queue": "billing"
}'
```

It moves what was in the queue when it started, and removes itself. Billing gets the message as if it were new, with four attempts again:

::: code-group

```text [Billing]
Waiting for messages. Press Ctrl+C to stop.
Charged $45.00 for order-…
```

:::

::: code-group

```text [Sales]
Placed order-… for a kettle
order-… is paid
```

:::

## Handling a message twice

A retry runs the whole handler again. The outbox takes care of what the bus sends and what you save in its transaction. It can't take back a call to another system: if Billing stops just after the provider charged the customer, the next attempt charges again.

So give such a call a key that stays the same, here the order's id, and let the provider skip a payment it has seen. Most providers support this, as an **idempotency key**.

## What you have

A payment that fails is retried, and one that keeps failing waits for you. But the customer is waiting as well, and nobody is keeping an eye on the order as a whole. That's what the [next page](/tutorial/saga) adds.

## See also

- [Retries and dead letters](/guide/recoverability), for the default policy, your own, and errors that aren't worth retrying
- [Handling dead letters](/guide/dead-letters), for the same on every broker
- [Idempotent handlers and duplicate messages](/guide/idempotent-handlers), for other ways to handle a message twice safely
