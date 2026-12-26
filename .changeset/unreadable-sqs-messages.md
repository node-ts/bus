---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-sqs-lambda': minor
---

Messages that can't be read are no longer lost, and no longer fail the messages around them (#374).

**Breaking:** `SqsTransport` moves a message without an SNS envelope, such as an S3 notification sent straight to the queue, to the dead letter queue instead of deleting it, so these messages can now build up there. Its body and attributes are unchanged, and its failure metadata has a `SnsEnvelopeMissing` error.

**Breaking:** `BusSqsLambdaReceiver` reads each record of a batch on its own. One that can't be read fails with an `UnreadableSqsRecord` error, and the others are handled. It used to fail the whole batch before any record was handled, even with `reportBatchItemFailures`. `receive()` no longer throws for such a record, so a receiver that wraps or extends it gets a message with a `readError` and a placeholder `domainMessage`.

`TransportMessage` gains an optional `readError`, which any `Receiver` can set to fail only a message it can't read.

`SqsTransport` can now dead-letter messages, unreadable or failed, that SQS rejected on every attempt: those from a FIFO queue, which keep their message group, and those that the failure metadata takes over a limit such as the maximum message size, which are sent without it.
