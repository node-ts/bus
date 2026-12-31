---
'@node-ts/bus-sqs': patch
---

A message whose handler outlasts its visibility timeout and then fails is no longer dead-lettered twice (#531). `SqsTransport` only copies a message to the dead letter queue while it still holds it, since another instance may have it otherwise. This needs no new permission.

What changes for such a message, on a queue that has a redrive policy, as those the bus makes do:

- It's dead-lettered when the same instance receives it again, without running the handler, and with the failure metadata of the first error. The first attempt has the outcome `settlement-failed`, with the error `SqsMessageNoLongerHeld`, rather than `dead-lettered`, so check alerts that go by the outcome.
- If another instance gets it first, or the service was restarted, its handler runs once more there. When it always takes too long, it can run more often than your recoverability policy says, up to `maxReceiveCount` times (15 by default). SQS then moves the message itself, without failure metadata.

A queue without a redrive policy works as before: the message is dead-lettered straight away, and could be twice. So does a service that isn't allowed to read the queue's attributes.
