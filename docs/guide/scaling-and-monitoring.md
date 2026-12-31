---
title: Monitoring and scaling
description: Which queues, metrics and logs of a service to alert on, on each broker, and how to choose its concurrency and number of instances.
---

# Monitoring and scaling

Alert on two things for every service: any message in its dead letter queue, and messages that wait too long in its queue. This page covers where to find those numbers on each broker, which logs to watch, and how to handle more messages.

## What to alert on

Watch these for each service, whichever broker it uses:

| Signal                                                               | What it means                                                                                                                                                              |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any message in the dead letter queue                                 | A message needs [someone to look at it](/guide/dead-letters)                                                                                                               |
| The oldest message keeps getting older, or the backlog keeps growing | The service has stopped, or can't keep up                                                                                                                                  |
| Failed attempts rise                                                 | A dependency is down or a release is broken. You see it before the dead letters, which take 41 minutes with the [default policy](/guide/recoverability#the-default-policy) |

**The backlog leaves out messages that are waiting to be retried**, so it can look empty while everything fails. Alert on failed attempts too. The waiting messages are in the `<queue>-retry-<n>ms` queues on RabbitMQ, the queue's scheduled messages on Azure Service Bus, `ZCARD 'bus:{<queue>}:delayed'` on Redis, and `nats stream subjects 'bus-queue~<queue>' 'bus.retry.>'` on NATS. With those being handled, they're also in `ApproximateNumberOfMessagesNotVisible` on Amazon SQS, and the rows with a `visible_at` in the future on Postgres. Google Cloud Pub/Sub's metrics include both. On a standard SQS queue, `ApproximateAgeOfOldestMessage` also leaves out messages that were received 3 times or more.

Where to find them:

| Transport            | Backlog                                                                                                                                           | Dead letters                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Amazon SQS           | `ApproximateAgeOfOldestMessage` and `ApproximateNumberOfMessagesVisible` in CloudWatch                                                            | `ApproximateNumberOfMessagesVisible` of the dead letter queue                           |
| RabbitMQ             | `messages_ready` of the service queue. Alert if its `consumers` is 0 too                                                                          | `messages_ready` of the dead letter queue                                               |
| Azure Service Bus    | Active messages of the service queue                                                                                                              | Active messages of the dead letter queue, which is a normal queue                       |
| Google Cloud Pub/Sub | `subscription/oldest_unacked_message_age` and `subscription/num_undelivered_messages` in Cloud Monitoring, of each of the service's subscriptions | `subscription/num_undelivered_messages` of `<dead letter queue>.dlq`                    |
| Postgres             | The first query below                                                                                                                             | The second query below                                                                  |
| Redis                | `XLEN 'bus:{<queue>}:queue'`, which includes messages being handled                                                                               | `XLEN 'bus:{<queue>}:dead-letter'`                                                      |
| NATS                 | `num_pending` of the service's consumers in `bus-messages` and `bus-queue~<queue>`, such as with `nats consumer report bus-messages`              | The messages of `bus.dead-letter.<queue>`, with `nats stream subjects bus-dead-letters` |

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

On MySQL and MariaDB:

```sql
SELECT count(*) FROM `workflows`.`bus_outgoing_messages`
WHERE due_at < utc_timestamp() - INTERVAL 5 MINUTE AND parked_at IS NULL;
```

On MongoDB, count the documents in `outgoingmessages` whose `dueAt` is more than 5 minutes ago. If the count grows, check that a bus that [sends stored messages](/guide/delayed-delivery#running-a-dedicated-scheduler) is running, then look for its `Failed to send` logs, which have the broker's error. Nothing is lost meanwhile. If it stays at a few, they're probably messages the broker refuses, or [replies that can't be delivered](/guide/delayed-delivery#replies-that-can-t-be-delivered). With [`parkAfterRefusals`](/guide/delayed-delivery#parked-messages), the bus stops trying those. `bus failed list --source stored --check` alerts on them, and this query then needs `and available_at <> 'infinity'` to leave them out.

[`@node-ts/bus-opentelemetry`](/guide/opentelemetry#metrics) records failed attempts as `node_ts_bus.failed.messages`, and the time from sending a message to handling it as `node_ts_bus.critical_time`, on any transport. [Which one do I need?](/guide/wide-events#which-one-do-i-need) compares it with logging a record of each message.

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

## Concurrency and instances

A bus handles one message at a time by default. `withConcurrency()` sets how many each instance handles at once, so a service handles up to its instances times its concurrency.

- **Raise the concurrency** when handlers mostly wait, such as for a database or an API. They share one Node.js process, so it doesn't help handlers that keep the CPU busy.
- **Add instances** for those, and run at least two so that one can stop without holding up the queue. Scale on the number of messages waiting or the age of the oldest, rather than on CPU, which stays low while handlers wait.

Before raising either, check that:

- **What the handlers use can take it.** The total is what your database and APIs see. On Postgres and MySQL, the pool needs [more connections than the concurrency](/guide/outbox#connections-postgres).
- **Handlers don't rely on order.** Messages that are handled at once finish in any order, and a retried message comes after later ones.
- **Workflows share a database.** The default `InMemoryPersistence` is separate in each instance, so a message would only find the workflows of the instance that received it. When two messages for one workflow are handled at once, [one is retried](/guide/workflows), so a busy workflow sees more retries as you scale.

On Amazon SQS, each message handled at once is a separate request loop, which asks for messages every `waitTimeSeconds` even when there are none. Three instances with a concurrency of 10 make about 3 requests a second to an empty queue, or nearly 8 million a month.

<a id="deploying"></a>

## Naming queues

Instances of a service share one `queueName`, so adding one needs no other change. Services never share one. [Deploying](/guide/deploying#naming-queues) covers naming queues and dead letter queues, and separating environments.

## Health checks

[`bus.health()`](/guide/health-checks) says whether an instance receives messages, and whether it can reach its broker and database. Alert on its `status` to hear of an outage from each instance, next to the numbers above, which also show a service that isn't running at all. It takes a while to notice some outages, which [depends on the transport](/guide/health-checks#how-soon-it-notices).

## See also

- [Handling dead letters](/guide/dead-letters), when there's one
- [Benchmarks](/guide/benchmarks), for what concurrency does to throughput on each transport
- [Deploying](/guide/deploying)
- [OpenTelemetry](/guide/opentelemetry), for metrics and traces of every message
- [Wide events](/guide/wide-events), to find out why messages fail or are slow
- [Logging](/guide/loggers), to send the bus' logs to your own logger
