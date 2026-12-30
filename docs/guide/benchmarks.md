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

Messages handled a second, as the median and the range of 5 rounds, on 30 December 2026:

| Transport       | Concurrency 1          | Concurrency 10         | Concurrency 50         | Concurrency 50, 20 ms | Sends                   | Latency        |
| --------------- | ---------------------- | ---------------------- | ---------------------- | --------------------- | ----------------------- | -------------- |
| RabbitMQ 4.3    | 1,254 (1,142–1,421)    | 8,658 (8,438–8,710)    | 31,230 (29,430–32,158) | 2,271 (2,205–2,275)   | 26,029 (19,814–26,687)  | 2.37 / 10.4 ms |
| Postgres 16     | 928 (512–958)          | 5,286 (707–5,988)      | 10,259 (9,707–10,513)  | 2,187 (271–2,208)     | 3,054 (2,994–3,077)     | 3.32 / 14.5 ms |
| Redis 8         | 7,701 (6,487–8,705)    | 21,633 (20,003–28,988) | 36,283 (34,067–40,982) | 2,313 (2,279–2,317)   | 63,559 (61,997–68,719)  | 1.16 / 2.83 ms |
| Valkey 8        | 6,434 (5,857–6,844)    | 22,682 (20,755–27,170) | 41,672 (39,342–42,836) | 2,330 (2,308–2,353)   | 66,951 (64,111–71,317)  | 1.21 / 2.35 ms |
| In-memory queue | 19,388 (16,819–22,705) | 19,233 (15,237–19,833) | 18,389 (17,009–23,145) | 2,415 (2,412–2,427)   | 81,206 (73,608–102,447) | 0.31 / 0.64 ms |

- **Concurrency 1, 10 and 50:** a backlog of messages whose handler does nothing.
- **Concurrency 50, 20 ms:** the same, with a handler that waits for 20 ms. The most that's possible is 2,500 a second.
- **Sends:** messages sent a second, 100 at a time.
- **Latency:** from sending a message to its handler starting, when 20 are sent a second. Half are faster than the first number, and 99 in 100 than the second.

And with a database, on the in-memory queue with a concurrency of 10 and [`withOutbox()`](/guide/outbox):

| Persistence | Handler sends a message | Workflow of two messages |
| ----------- | ----------------------- | ------------------------ |
| Postgres 16 | 2,663 (2,627–2,797)     | 2,107 (2,071–2,228)      |
| MongoDB 7   | 817 (620–826)           | 690 (558–729)            |

A handler that sends a message without an outbox or a database handled 6,339 messages a second.

It ran on an AMD Ryzen AI 7 PRO 350 laptop with 16 threads and 54 GB of memory, with Linux and Node.js 24.11.1. The brokers and databases ran in containers on the same machine, with the settings in the repository's `docker-compose.yml`. Other work was running on it, with a load average of 2 to 7.

### What they say

Raise the [concurrency](/guide/scaling-and-monitoring#concurrency-and-instances) for handlers that wait. With 20 ms of waiting, a concurrency of 50 handles nearly 50 times as many messages as a concurrency of 1 could, on every transport.

### What they don't say

- **Which broker is faster.** Each was set up as the tests need it, not tuned, and they don't make the same promises: they differ in what they write to disk before they confirm a message, for example.
- **What you'll get.** There was no network between the bus and the broker. Over one, each message takes longer, so the concurrency matters more.
- **Azure Service Bus and Amazon SQS.** Only emulators of them run locally, and how fast those are says nothing about the real service.

## Requests on Amazon SQS

AWS bills by the request, so for SQS the benchmarks count those. This is for each message, before and after the transport [sent requests in batches](/transports/amazon-sqs#requests-and-cost), on LocalStack:

| Requests for each message                  | Before | After |
| ------------------------------------------ | ------ | ----- |
| Publishing, 100 messages of a type at once | 1      | 0.10  |
| Receiving                                  | 1      | 1     |
| Deleting, concurrency 1                    | 1      | 1     |
| Deleting, concurrency 10                   | 1      | 0.89  |
| Deleting, concurrency 50                   | 1      | 0.34  |

A bus only deletes messages together when it has many to delete at once, so the faster SQS answers, the fewer it saves. LocalStack is slow when it's busy. With a stand-in for SQS that answers every request after 10 ms, and handlers that take 5 to 50 ms, deleting took 0.90 requests for each message at a concurrency of 10, 0.57 at 50 and 0.32 at 100. Throughput was the same before and after. None of this was measured on AWS itself.

## See also

- [Monitoring and scaling](/guide/scaling-and-monitoring), to choose a concurrency and the number of instances
- [Amazon SQS](/transports/amazon-sqs#requests-and-cost), for what the transport's requests cost
- [Transactional outbox](/guide/outbox)
