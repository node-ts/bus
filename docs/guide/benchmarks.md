---
title: Benchmarks
description: How many messages a second a bus handles on each transport, how many requests it makes on Amazon SQS, and how to measure it on your own machine.
---

# Benchmarks

These numbers show what a service's options do, such as its concurrency and the outbox, on one machine. Run the same benchmarks on yours before you rely on them: how fast your handlers, broker and network are matters more than anything here.

## Running them

In a clone of [the repository](https://github.com/node-ts/bus), with Docker, Node.js and pnpm:

```sh
pnpm i
pnpm build
docker compose up -d --wait
pnpm bench
```

It takes about 25 minutes. `--only sqs,postgres` measures only those, and `--quick` checks in under a minute that everything works, without useful numbers. `--against ../other-checkout` compares two versions, built in two folders, by running them in turns.

Every round runs in a process of its own, on new queues. After rounds to warm up, it prints the median of 5 rounds, and the lowest and highest. It fails if a message is lost.

## Throughput and latency

Messages handled a second, as the median and the range of 5 rounds, on 30 December 2026, and for NATS on the day after:

| Transport       | Concurrency 1          | Concurrency 10         | Concurrency 50         | Concurrency 50, 20 ms | Sends                    | Latency        |
| --------------- | ---------------------- | ---------------------- | ---------------------- | --------------------- | ------------------------ | -------------- |
| RabbitMQ 4.3    | 1,411 (1,377–1,453)    | 7,960 (1,074–8,571)    | 29,229 (26,399–30,491) | 2,233 (2,220–2,264)   | 21,748 (20,182–24,518)   | 2.49 / 9.88 ms |
| Postgres 16     | 1,000 (956–1,030)      | 6,194 (6,123–6,305)    | 9,929 (9,016–11,649)   | 2,210 (2,189–2,232)   | 3,142 (2,418–3,172)      | 3.80 / 6.73 ms |
| Redis 8         | 8,845 (7,019–9,421)    | 27,937 (24,965–28,289) | 42,195 (37,703–43,381) | 2,309 (2,258–2,319)   | 75,777 (58,791–79,410)   | 1.67 / 2.55 ms |
| Valkey 8        | 7,268 (7,087–8,163)    | 22,935 (20,145–23,555) | 32,185 (31,514–33,404) | 2,322 (2,291–2,331)   | 56,799 (55,843–58,541)   | 1.14 / 1.81 ms |
| NATS 2.15       | 6,159 (5,709–7,309)    | 23,289 (21,476–23,717) | 33,405 (33,320–33,905) | 2,297 (2,282–2,337)   | 39,151 (38,387–39,222)   | 1.40 / 2.58 ms |
| In-memory queue | 29,498 (26,400–30,622) | 29,659 (27,327–31,588) | 28,250 (24,455–30,285) | 2,414 (2,409–2,424)   | 126,282 (85,384–140,276) | 0.30 / 0.62 ms |

- **Concurrency 1, 10 and 50:** a backlog of messages whose handler does nothing.
- **Concurrency 50, 20 ms:** the same, with a handler that waits for 20 ms. The most that's possible is 2,500 a second.
- **Sends:** messages sent a second, 100 at a time.
- **Latency:** from sending a message to its handler starting, when 20 are sent a second. Half are faster than the first number, and 99 in 100 than the second.

And with a database, on the in-memory queue with a concurrency of 10 and [`withOutbox()`](/guide/outbox):

| Persistence | Handler sends a message | Workflow of two messages |
| ----------- | ----------------------- | ------------------------ |
| Postgres 16 | 2,747 (2,569–2,934)     | 2,215 (1,975–2,287)      |
| MongoDB 7   | 943 (111–966)           | 727 (699–802)            |

A handler that sends a message without an outbox or a database handled 10,056 messages a second.

Two things to know when you read these:

- **Some rounds stalled.** RabbitMQ's lowest number with a concurrency of 10 (1,074) and MongoDB's for a handler that sends (111) come from rounds that took 7 to 9 times as long as the median one. We don't know why. In another run of 12 rounds, RabbitMQ stalled once, for about 4 seconds. Go by the median there, and not by the low end of the range.
- **The in-memory queue is mostly measured while it warms up.** It gets slower with a long backlog, so its rounds have at most 5,000 messages. With a handler that does nothing, those take about 0.2 seconds, in a process that has only just started. So its first three columns don't show what it can do for longer, nor what concurrency does to it.

It ran on an AMD Ryzen AI 7 PRO 350 laptop with 16 threads and 54 GB of memory, with Linux and Node.js 24.11.1. The brokers and databases ran in containers on the same machine, with the settings in the repository's `docker-compose.yml`. Other work was running on it, with a load average of 1 to 6.

### What they say

Raise the [concurrency](/guide/scaling-and-monitoring#concurrency-and-instances) for handlers that wait. With 20 ms of waiting, a concurrency of 50 handles nearly 50 times as many messages as a concurrency of 1 could, on every transport.

### What they don't say

- **Which broker is faster.** Each was set up as the tests need it, not tuned, and they don't make the same promises: they differ in what they write to disk before they confirm a message, for example.
- **What you'll get.** There was no network between the bus and the broker. Over one, each message takes longer, so the concurrency matters more.
- **Azure Service Bus, Amazon SQS and Google Cloud Pub/Sub.** Only emulators of them run locally, and how fast those are says nothing about the real service.

## Requests on Amazon SQS

AWS bills by the request, so for SQS the benchmarks count those. This is for each message, before and after the transport [sent requests in batches](/transports/amazon-sqs#requests-and-cost), on LocalStack:

| Requests for each message                  | Before | After |
| ------------------------------------------ | ------ | ----- |
| Publishing, 100 messages of a type at once | 1      | 0.10  |
| Receiving                                  | 1      | 1     |
| Deleting                                   | 1      | 1     |

Messages that are sent one after another, or have different types, still take a request each. None of this was measured on AWS itself.

## See also

- [Monitoring and scaling](/guide/scaling-and-monitoring), to choose a concurrency and the number of instances
- [Amazon SQS](/transports/amazon-sqs#requests-and-cost), for what the transport's requests cost
- [Transactional outbox](/guide/outbox)
