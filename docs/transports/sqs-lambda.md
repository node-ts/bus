---
title: AWS Lambda (SQS)
titleTemplate: 'SQS messages in AWS Lambda with TypeScript | @node-ts/bus'
description: Handle Amazon SQS messages in an AWS Lambda function written in TypeScript, with partial batch failures, using @node-ts/bus-sqs-lambda.
---

# AWS Lambda (SQS)

`@node-ts/bus-sqs-lambda` lets an AWS Lambda function that's triggered by an SQS queue pass each batch of messages to the bus, instead of the bus polling the queue itself. Handlers, workflows and retries work as they do in a long running service. This page covers configuring it and handling partial batch failures.

<PackageBadge pkg="bus-sqs-lambda" />

## Installation

It's used with the [Amazon SQS](/transports/amazon-sqs) transport, which sends and publishes messages. Create the queue, topics and subscriptions at deploy time with [`bus provision`](/guide/provisioning), and give the function's role the transport's [runtime permissions](/transports/amazon-sqs#runtime-permissions).

For Lambda to read the queue, the role also needs `sqs:GetQueueAttributes` on the service queue, and permission to write its logs, such as AWS's managed policy `AWSLambdaBasicExecutionRole`. The managed policy `AWSLambdaSQSQueueExecutionRole` has both, but lets the function read and delete from every queue. Set the transport's `visibilityTimeout` for the function too: Lambda refuses a trigger on a queue whose visibility timeout is shorter than the function's own timeout, but doesn't check again when you raise the function's timeout, and messages are then handled twice. [AWS recommends](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html) six times as long. The default is 30 seconds.

::: code-group

```sh [npm]
npm i @node-ts/bus-sqs-lambda @node-ts/bus-sqs @node-ts/bus-core
npm i -D @types/aws-lambda
```

```sh [pnpm]
pnpm add @node-ts/bus-sqs-lambda @node-ts/bus-sqs @node-ts/bus-core
pnpm add -D @types/aws-lambda
```

```sh [yarn]
yarn add @node-ts/bus-sqs-lambda @node-ts/bus-sqs @node-ts/bus-core
yarn add -D @types/aws-lambda
```

:::

## Configuration

Configure the bus with the SQS transport and a `BusSqsLambdaReceiver`, initialize it when the module loads, and pass each event to `bus.receive()`. Don't call `bus.start()`: Lambda reads the queue instead. `initialize()` checks that the queue, topics and subscriptions exist on each cold start. To save those calls, turn the check off with `withResourceVerification(false)` once your deploys provision reliably.

<<< @/snippets/sqs-lambda.ts

To deploy it as one file, see [Bundling](/guide/bundling#aws-lambda) for the esbuild options.

The bus doesn't renew the visibility timeout of these records, since Lambda holds them, and `withMaxLeaseRenewal()` can't be used with a receiver.

Each record is dispatched to its handlers, at most `withConcurrency()` at a time. Records that succeed are left for Lambda to delete. A record whose message has [no handler](/guide/recoverability#messages-with-no-handler) fails, unless `withUnhandledMessages()` discards it. A record that fails is settled by the [recoverability policy](/guide/recoverability#receivers): when it's retried, its visibility timeout is set to the policy's delay and it's treated as failed, so that Lambda retries it. When it's dead-lettered, or a handler calls `ctx.failMessage()`, it's moved to the dead letter queue with its failure metadata and treated as handled. A record whose handler calls `ctx.returnMessage()` is retried the same way.

Messages sent from the Lambda's bus carry the URL of the transport's queue as their return address, so [replies](/guide/workflows/request-reply) to them go to that queue. Configure the transport with the Lambda's source queue, as `queueArn` or as `queueName` with `awsAccountId` and `awsRegion`, as it already needs for retries and dead-lettering.

By default, if any record fails, `bus.receive()` rejects once the whole batch has been handled, which fails the invocation. Lambda then deletes nothing, so the bus first deletes the records that succeeded from the transport's queue, and only the failed ones are delivered again. This uses `sqs:DeleteMessage`, which is in the transport's [runtime permissions](/transports/amazon-sqs#runtime-permissions). A record that can't be deleted is logged and delivered again, and so is the rest of the batch if the function times out first, so make handlers [idempotent](/guide/idempotent-handlers), or use [`withOutbox()`](/guide/outbox), whose inbox skips a record that was already handled.

## Partial batch failures

To report the failed records to Lambda instead of failing the invocation, pass `reportBatchItemFailures: true`. Lambda then deletes the records that succeeded itself. `bus.receive()` resolves with an [`SQSBatchResponse`](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html#services-sqs-batchfailurereporting) listing the failed records:

<<< @/snippets/sqs-lambda-batch-failures.ts

::: warning
The Lambda's SQS event source mapping must include `ReportBatchItemFailures` in its `FunctionResponseTypes`. Without it, Lambda ignores the response, and deletes the failed records along with the rest of the batch.
:::

Records are handled concurrently, so on a FIFO queue a failed record doesn't stop later records in the same message group from being handled. Without `reportBatchItemFailures`, those later records are kept on the queue and handled again after the failed one, in order.

::: warning FIFO queues without `reportBatchItemFailures`
The later records are handled again on every retry of the failed one. With the default policy, a record that has no handler makes them run 10 times over about 41 minutes. To avoid it, do one of these:

- Turn on `reportBatchItemFailures`, so they're handled once and deleted, though before the failed record rather than after it.
- Use [`withOutbox()`](/guide/outbox), whose inbox skips those already handled.
- [Discard by name](/guide/recoverability#discarding-them) messages whose handler isn't coming.

Each delivery also counts towards the queue's `maxReceiveCount`, even with `withOutbox()`. If that's below the policy's attempts, SQS dead-letters the later records even though they were handled.
:::

## Records that can't be read

A record that isn't a bus message, such as malformed JSON or an S3 notification sent straight to the queue, [can't be read](/transports/amazon-sqs#messages-that-can-t-be-read). Only that record fails, with an `UnreadableSqsRecord` error that's logged with its message id and the cause. The rest of the batch is handled as usual, and middleware, handlers and the recoverability policy don't see the record.

It fails on every delivery, until SQS moves it unchanged to the dead letter queue after `maxReceiveCount` receives, without [failure metadata](/guide/recoverability#failure-metadata). `bus provision` sets this up with the queue's redrive policy. If you create the queue yourself, give it one, or the record is delivered again until the queue's retention period ends and it's lost.

On a FIFO queue, SQS holds back the later messages of its group until it's moved. Records of the group that were in the same batch are handled once, and aren't repeated with it.

If you extend or wrap `BusSqsLambdaReceiver`, these records are in the `failures` passed to `toReceiveResult()`. There's no message to give you, so `message.domainMessage` is a placeholder named `@node-ts/bus-sqs-lambda/unreadable-record`, and `message.readError` is the `UnreadableSqsRecord`. The record is in `message.raw`.

::: warning
If your receiver wraps ours and rebuilds messages, keep `readError`. Without it, the bus treats the placeholder as a message with no handler, and what's dead-lettered says so instead of why the record couldn't be read. If you discard every message with no handler, the record is lost.
:::

## See also

- [`examples/sqs-lambda`](https://github.com/node-ts/bus/tree/master/examples/sqs-lambda), a function you can deploy to LocalStack and run
- [Amazon SQS](/transports/amazon-sqs)
- [Bundling](/guide/bundling)
- [Shutting down cleanly](/getting-started/shutting-down)
- [`BusSqsLambdaReceiver`](/api/bus-sqs-lambda/classes/BusSqsLambdaReceiver) in the API reference
