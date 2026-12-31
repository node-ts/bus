---
title: Long tasks
description: How long a handler can take, and how to run tasks that take longer, such as encoding a video, without blocking handlers.
---

# Long tasks

Some tasks take longer than a handler should, such as encoding a video or preparing a large file for download. This page covers how long a handler can take, why such a task shouldn't run in one, and an approach that works.

## How long a handler can take

A queue only holds a message for the instance that received it for a while. If it isn't handled by then, the queue takes the instance for dead and delivers the message again. The bus **renews that time while a handler runs**, for up to 5 minutes, so a slow handler doesn't have its message handled twice:

| Transport                                                                                                                                                                       | Holds a message for                                                                           | Renewed by                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Amazon SQS](/transports/amazon-sqs), [Postgres](/transports/postgres), [Redis](/transports/redis), [NATS](/transports/nats), [Google Cloud Pub/Sub](/transports/google-pubsub) | Its visibility timeout, `ackWaitMs` on NATS or ack deadline on Pub/Sub, 30 seconds by default | The bus, every third of it, for up to `withMaxLeaseRenewal()`                   |
| [Azure Service Bus](/transports/azure-service-bus)                                                                                                                              | Its lock                                                                                      | The transport, for up to `maxAutoLockRenewalDurationInMs`, 5 minutes by default |
| [RabbitMQ](/transports/rabbitmq#messages-that-never-finish)                                                                                                                     | As long as it's connected, up to its `consumer_timeout`, 30 minutes                           | Nothing                                                                         |
| [AWS Lambda](/transports/sqs-lambda)                                                                                                                                            | The queue's visibility timeout                                                                | Nothing. Set it above the function's timeout                                    |

If your handlers can take longer than 5 minutes, raise the limit:

<<< @/snippets/long-running-processes.ts#renewal

The limit is there for a handler that never finishes. Its message is only tried again once the limit has passed, so don't set it much higher than you need. If the process stops, nothing renews the message, and it's delivered again within one visibility timeout. `withMaxLeaseRenewal(0)` renews nothing. Only call it with a transport that the bus renews messages on: with another, such as `InMemoryQueue` in a test, `build()` throws `LeaseRenewalNotSupported`.

When a message can't be held any longer, `ctx.signal` is aborted with `MessageLeaseEnded`, so that the handler [can stop](/getting-started/shutting-down#stopping-a-handler-early) before another instance starts. Its `why` is:

- `maximum-reached`: the limit has passed. The signal is aborted a third of the visibility timeout before the message is delivered again.
- `not-renewed`: the broker or database didn't answer in time.
- `taken-over`: the message was already held by another receiver, or removed.

The last two mostly mean that the process couldn't renew it in time:

- **Code that blocks the event loop**, such as parsing a large file or hashing passwords synchronously, blocks renewals too. Run it in a [worker thread](https://nodejs.org/api/worker_threads.html).
- **A pool that's used up.** A `Pool` that the Postgres transport shares with your handlers, or with a persistence's transactions, needs more connections than the bus' concurrency. Otherwise nothing is left to renew with.

A message can still be delivered twice, so keep handlers [idempotent](/guide/message-attributes/message-id), or use the [outbox](/guide/outbox).

## Why not in a handler

A long task in a handler blocks that worker from handling other messages while it waits. If the service is deployed or crashes halfway, the task starts again from the beginning, since the message is delivered again. A shutdown waits for it, or cuts it off. Handlers should finish as quickly as they can.

Say a command, `EncodeVideo`, can take up to an hour. Its handler can't wait for the encoding to finish. Instead, it should start the work somewhere else, and events should report its progress.

## A naive approach

One way that's **not recommended** is to run the task in the background:

<<< @/snippets/long-running-processes.ts#naive

The command is deleted straight away, but:

- Nothing retries the task if it fails, and nothing publishes a message to say it did.
- Nothing balances the load. One instance may receive every `EncodeVideo` command and run hundreds of tasks until it crashes.
- When the service restarts, the tasks running in the background are lost and not retried.

## A task per job

If your application runs on Kubernetes, ECS, Docker Swarm or similar, start a container task for each job, and leave it to the scheduler to place it. Scaling then follows the number of jobs. The handler starts the task and returns:

<<< @/snippets/long-running-processes.ts#task

The task publishes an event such as `VideoEncoded` when it's done.

### Recovering from failed tasks

Starting tasks from handlers doesn't help when a task fails or the scheduler stops it. A [workflow](/guide/workflows) can track each job: start it on `VideoEncodingStarted`, listen for the scheduler's [own messages](/guide/messages/system-messages) that report a task exited, start the task again when needed, and complete on `VideoEncoded`.

## See also

- [Workflows](/guide/workflows)
- [Messages that never finish](/guide/recoverability#messages-that-never-finish)
- [Messages from other systems](/guide/messages/system-messages)
