---
'@node-ts/bus-sqs': minor
'@node-ts/bus-sqs-lambda': minor
---

Messages that can't be read are no longer lost, and no longer fail the messages around them (#374).

`SqsTransport` moves a message without an SNS envelope, such as an S3 notification sent straight to the queue, to the dead letter queue instead of deleting it. Its body and attributes are unchanged, and its failure metadata has a `SnsEnvelopeMissing` error. A message that already has the 10 attributes SQS allows is dead-lettered without failure metadata, which SQS would have rejected.

`BusSqsLambdaReceiver` reads each record of a batch on its own. One that can't be read fails with an `UnreadableSqsRecord` error, and the others are handled. It used to fail the whole batch before any record was handled, even with `reportBatchItemFailures`.
