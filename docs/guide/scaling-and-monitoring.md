---
title: Scaling and monitoring
description: Run a service in production with queues of its own, choose its concurrency and instances, check its health, and know which metrics and logs to alert on.
---

# Scaling and monitoring

A service on the bus scales by running more copies of itself, which share one queue. This page covers naming queues, how many messages to handle at once, deploying, health checks, and what to watch and alert on.

## Naming queues

**Every instance of a service uses the same `queueName`, and no other service does.** The broker gives each message in a queue to one of its readers. If two services share a queue, each gets some of the other's messages, which it has [no handler for](/guide/recoverability#messages-with-no-handler), so they're retried and can end up dead-lettered.

Give each service its own dead letter queue too, with `deadLetterQueueName`. The default is one that every service shares, `dlq` on Amazon SQS and `dead-letter` on RabbitMQ and Azure Service Bus, so you can't alert on one service's failures or replay only its messages. Postgres and Redis keep each queue's dead letters apart.

When environments such as staging and production share a broker, separate their topics or exchanges as well as their queues, or each receives the other's events. Use an AWS account, RabbitMQ virtual host, Service Bus namespace, Postgres schema or Redis `keyPrefix` for each. On Amazon SQS and Azure Service Bus, `resolveTopicName` can add a prefix instead.

## Concurrency and instances

A bus handles one message at a time by default. `withConcurrency()` sets how many each instance handles at once, so a service handles up to its instances times its concurrency.

- **Raise the concurrency** when handlers mostly wait, such as for a database or an API. They share one Node.js process, so it doesn't help handlers that keep the CPU busy.
- **Add instances** for those, and run at least two so that one can stop without holding up the queue. Scale on the number of messages waiting or the age of the oldest, rather than on CPU, which stays low while handlers wait.

Before raising either, check that:

- **What the handlers use can take it.** The total is what your database and APIs see. On Postgres, the pool needs [more connections than the concurrency](/guide/outbox#connections-postgres).
- **Handlers don't rely on order.** Messages that are handled at once finish in any order, and a retried message comes after later ones.
- **Workflows share a database.** The default `InMemoryPersistence` is separate in each instance, so a message would only find the workflows of the instance that received it. When two messages for one workflow are handled at once, [one is retried](/guide/workflows), so a busy workflow sees more retries as you scale.

On Amazon SQS, each message handled at once is a separate request loop, which asks for messages every `waitTimeSeconds` even when there are none. Three instances with a concurrency of 10 make about 3 requests a second to an empty queue, or nearly 8 million a month.

## Deploying

Provision before the new version starts, and [prune](/guide/provisioning#when-to-prune) once the old one is gone. In between, both versions read the same queue:

- An old instance can receive a message that only the new version handles. It's retried until a new instance takes it, if the deployment doesn't [take too long](/guide/recoverability#how-long-a-deployment-can-take).
- Each version receives messages that the other sent. Messages of the old shape can also turn up long afterwards, from a dead letter queue or [delayed delivery](/guide/delayed-delivery). So make new fields optional, and stop using a field everywhere before you remove it. For any other change, declare a message with a new name, and handle both until the old one is no longer sent.

Give each instance [time to finish its messages](/getting-started/shutting-down) before it's killed.

## Health checks

`bus.state` is `starting`, `started`, `stopping` or `stopped`. Use it for a readiness check, so that a rollout waits until the new instance is receiving messages:

<<< @/snippets/health-check.ts#readiness

`initialize()` rejects if the broker can't be reached or something [isn't provisioned](/guide/provisioning#checking-resources-at-startup), which ends this process, for the platform to start it again.

**The state doesn't say whether the broker can be reached.** It stays `started` during an outage, while the bus keeps trying. So don't restart instances because the broker is down: they recover by themselves, unless you limit RabbitMQ's [`connectionRecovery`](/transports/rabbitmq#configuration), and a new one may not start until it's back. For liveness, check only that the process answers. To find a service that has stopped handling messages, alert on its queue, as below.

A send-only bus, or one with a [receiver](/transports/sqs-lambda), is never started, so its state is always `stopped`.

## What to alert on

Watch these for each service, whichever broker it uses:

| Signal                                                               | What it means                                                                                                                                                              |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any message in the dead letter queue                                 | A message needs [someone to look at it](/guide/recoverability#replaying-dead-lettered-messages)                                                                            |
| The oldest message keeps getting older, or the backlog keeps growing | The service has stopped, or can't keep up                                                                                                                                  |
| Failed attempts rise                                                 | A dependency is down or a release is broken. You see it before the dead letters, which take 41 minutes with the [default policy](/guide/recoverability#the-default-policy) |

**The backlog leaves out messages that are waiting to be retried**, so it can look empty while everything fails. Alert on failed attempts too. The waiting messages are in the `<queue>-retry-<n>ms` queues on RabbitMQ, the queue's scheduled messages on Azure Service Bus and `ZCARD 'bus:{<queue>}:delayed'` on Redis. With those being handled, they're also in `ApproximateNumberOfMessagesNotVisible` on Amazon SQS, and the rows with a `visible_at` in the future on Postgres. On a standard SQS queue, `ApproximateAgeOfOldestMessage` also leaves out messages that were received 3 times or more.

Where to find them:

| Transport         | Backlog                                                                                | Dead letters                                                      |
| ----------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Amazon SQS        | `ApproximateAgeOfOldestMessage` and `ApproximateNumberOfMessagesVisible` in CloudWatch | `ApproximateNumberOfMessagesVisible` of the dead letter queue     |
| RabbitMQ          | `messages_ready` of the service queue. Alert if its `consumers` is 0 too               | `messages_ready` of the dead letter queue                         |
| Azure Service Bus | Active messages of the service queue                                                   | Active messages of the dead letter queue, which is a normal queue |
| Postgres          | The first query below                                                                  | The second query below                                            |
| Redis             | `XLEN 'bus:{<queue>}:queue'`, which includes messages being handled                    | `XLEN 'bus:{<queue>}:dead-letter'`                                |

For RabbitMQ, `rabbitmqctl list_queues name messages_ready consumers` prints them. For the Postgres transport, with its tables in the `bus` schema:

```sql
select queue, count(*), max(now() - visible_at) as waiting_for
from bus.transport_messages where visible_at <= now() group by queue;

select queue, count(*) from bus.transport_dead_letters group by queue;
```

With [delayed delivery](/guide/delayed-delivery) or the [outbox](/guide/outbox), also alert on messages that should have been sent by now, since they wait in the database rather than on a queue. On Postgres:

```sql
select count(*) from workflows.outgoing_messages where due_at < now() - interval '5 minutes';
```

On MongoDB, count the documents in `outgoingmessages` whose `dueAt` is more than 5 minutes ago. If the count grows, check that a bus that [sends stored messages](/guide/delayed-delivery#running-a-dedicated-scheduler) is running, then look for its `Failed to send` logs, which have the broker's error. Nothing is lost meanwhile. If it stays at a few, they're probably messages the broker refuses, or [replies that can't be delivered](/guide/delayed-delivery#replies-that-can-t-be-delivered). With [`parkAfterRefusals`](/guide/delayed-delivery#parked-messages), the bus stops trying those. `bus failed list --source stored --check` alerts on them, and this query then needs `and available_at <> 'infinity'` to leave them out.

[`@node-ts/bus-opentelemetry`](/guide/opentelemetry#metrics) records failed attempts as `node_ts_bus.failed.messages`, and the time from sending a message to handling it as `node_ts_bus.critical_time`, on any transport.

### Logs

These come from the bus' [logger](/guide/loggers), and are worth an alert:

| Message                                                          | Level   | What it means                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Moving message to the dead letter queue`                        | `warn`  | Logged for each message the bus dead-letters, with its `messageName`, `messageId` and `failure`                                                                                                                  |
| `Failed to handle and dispatch message from transport`           | `error` | The bus couldn't read or settle a message, such as when the broker is down, the queue was deleted or a permission is missing                                                                                     |
| `Earlier deliveries of a message ended without it being settled` | `warn`  | A message [may be crashing the service](/guide/recoverability#messages-that-never-finish). Not on Amazon SQS or Azure Service Bus, where the broker dead-letters these messages itself, without failure metadata |
| `Parked stored messages`                                         | `error` | The transport kept refusing messages, so the bus [stopped sending them](/guide/delayed-delivery#parked-messages) until you replay them. `parkedSinceLastLog` has how many, and `bus failed list` prints them all |
| `No handlers were registered for message`                        | `warn`  | Normal during a deployment. At other times, a [subscription is left over](/guide/recoverability#leftover-subscriptions)                                                                                          |

`Message was unsuccessfully handled` is logged as an error for each failed attempt, including those that succeed when they're retried, so alert on its rate rather than on each one.

## See also

- [Provisioning](/guide/provisioning)
- [Recoverability](/guide/recoverability)
- [Shutting down cleanly](/getting-started/shutting-down)
- [`BusState`](/api/bus-core/enumerations/BusState) in the API reference
