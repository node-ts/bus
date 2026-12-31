---
title: Health checks
titleTemplate: ':title for message consumers | @node-ts/bus'
description: Use bus.health() for the liveness and readiness probes of Kubernetes, Amazon ECS and NestJS, and to alert when a service can't reach its broker or database.
---

# Health checks

`bus.health()` says how a bus is doing, with a separate answer for each thing that asks. It goes by what the bus has already noticed, so it returns at once, never throws, and sends nothing to the broker or database. Call it as often as you like.

## Which answer to use

| Answer   | The question                               | Use it for                                   | In an outage of the broker or database |
| -------- | ------------------------------------------ | -------------------------------------------- | -------------------------------------- |
| `live`   | Is this process worth keeping?             | A liveness probe, which restarts the process | Stays `true`                           |
| `ready`  | Has it started, and does it take messages? | A readiness probe, which holds up a rollout  | Stays `true`                           |
| `status` | Does it work now?                          | Alerts                                       | `unhealthy`, after 5 seconds           |

**Don't restart instances because the broker is down.** The bus reconnects by itself, and a new process may not start until the broker is back. So `live` is only false once the transport has given up for good, such as after `connectionRecovery.maxRetries` on [RabbitMQ](/transports/rabbitmq#configuration).

`ready` becomes true once the bus is started and the broker has answered it, and stays true until the bus is stopped or disposed, or a signal tells it to shut down. If the queue is missing, or the service isn't allowed to read it, it never becomes true, and the rollout stops there. A bus that only sends, or that has a `Receiver`, is ready once it's initialized.

## Answering probes

Answer both probes from one small HTTP server, and start it before the bus:

<<< @/snippets/health-check.ts#probes

It only answers with a status code. The rest of `bus.health()` holds no host, user, queue or message name, nor the text of an error, but it does tell others when you have an outage, so only show it on an internal port.

In NestJS, [add a controller](/guide/nestjs#health-checks).

### Kubernetes

```yaml
livenessProbe:
  httpGet: { path: /live, port: 8080 }
readinessProbe:
  httpGet: { path: /ready, port: 8080 }
```

It needs no startup probe, since `live` is true while the bus starts.

### Amazon ECS

ECS has one health check, and replaces a task that fails it. Use `ready`, so that a deployment waits for the new tasks:

```json
{
  "healthCheck": {
    "command": [
      "CMD",
      "node",
      "-e",
      "fetch('http://localhost:8080/ready').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
    ],
    "startPeriod": 60
  }
}
```

Make `startPeriod` longer than the service takes to start, in seconds. If you pause a bus with `stop()` while its process goes on, use `/live` instead: a paused bus isn't ready, so ECS would replace its task.

### An API that can't work without the broker

If a service also answers HTTP requests, and can't do so without the broker, its readiness probe can check that `status` is `healthy`. Kubernetes then sends it no requests in an outage. The cost is that every instance fails at the same time, so callers get no answer at all rather than your own error, and a rollout can't go on until the broker is back.

## Alerts

Alert when `status` is `unhealthy` for longer than a restart of the broker takes. `transport`, `persistence` and `dispatcher` say which part it is. Each has a `status`, and when it isn't `up`, usually `since`, a `reason` and a `code` such as `ECONNREFUSED`:

- `transport` is the connection to the broker.
- `persistence` is the connection to the database.
- `dispatcher` is the sending of stored messages, such as [delayed](/guide/delayed-delivery) ones. It's only there on a bus that sends them. If [a dedicated scheduler](/guide/delayed-delivery#running-a-dedicated-scheduler) does that for your service, probe the scheduler too, and alert on [messages that are overdue](/guide/scaling-and-monitoring#what-to-alert-on).

An `unknown` part has nothing to go by, such as a transport that hasn't been started. It doesn't make the bus unhealthy, or not ready.

With [`withOutbox()`](/guide/outbox) on Postgres or MySQL, handlers that use up the connection pool look like an outage of the database after 10 seconds, since the bus can't ask for stored messages either. Make the pool larger than the bus' concurrency.

Also [alert on the queue](/guide/scaling-and-monitoring), which shows a service that isn't running at all.

### Stuck handlers

The bus can't tell a stuck handler from a slow one, so it doesn't judge. `handling` has how many messages are being handled, how many can be, and how long the longest has taken. Compare that with what your own handlers take:

<<< @/snippets/health-check.ts#stuck

## How soon it notices

The bus waits for 5 seconds after it notices an outage before `status` changes, so that a short interruption doesn't alert anyone. These are the times from the start of an outage to `unhealthy`, measured on an idle service:

| Adapter                                                           | It refuses connections | It stops answering, or is off the network    |
| ----------------------------------------------------------------- | ---------------------- | -------------------------------------------- |
| [RabbitMQ](/transports/rabbitmq#configuration)                    | 5 seconds              | 3 minutes, or 31 seconds with `heartbeat=10` |
| [Amazon SQS](/transports/amazon-sqs)                              | 5 seconds              | 17 seconds                                   |
| [Azure Service Bus](/transports/azure-service-bus)                | 5 seconds              | 2 minutes                                    |
| [Google Cloud Pub/Sub](/transports/google-pubsub)                 | 5 seconds              | 40 seconds                                   |
| [Redis and Valkey](/transports/redis)                             | 5 seconds              | 17 seconds                                   |
| [NATS](/transports/nats)                                          | 5 seconds              | 20 seconds                                   |
| [Postgres](/transports/postgres), as the transport or persistence | 11 seconds             | 11 seconds                                   |
| [MySQL and MariaDB](/persistence/mysql)                           | 7 seconds              | 10 seconds                                   |
| [MongoDB](/persistence/mongodb)                                   | 5 seconds              | 10 seconds                                   |

A NATS cluster that lost most of its servers still accepts connections. That's noticed in 20 seconds too.

Once the broker or database answers again, `status` is `healthy` as soon as the bus has reconnected. That took up to 25 seconds for a broker, and it can take up to a minute for a persistence, since the bus waits longer between attempts the longer an outage lasts.

It can take longer:

- **On Amazon SQS and Postgres, while every worker is handling a message.** Nothing is read meanwhile, so nothing fails.
- **On a persistence, when the bus doesn't send stored messages.** A bus that does asks the database every second. Any other never notices an outage of Postgres or MySQL, so its `persistence` is always `unknown`, and notices that MongoDB stopped answering after about 40 seconds.

On [AWS Lambda](/transports/sqs-lambda), Lambda reads the queue, so `transport` is `unknown`, and there's nothing to probe.

## See also

- [Deploying](/guide/deploying)
- [Scaling and monitoring](/guide/scaling-and-monitoring)
- [Shutting down cleanly](/getting-started/shutting-down)
- [`BusHealth`](/api/bus-core/interfaces/BusHealth) and [`ConnectionHealth`](/api/bus-core/interfaces/ConnectionHealth) in the API reference
