---
'@node-ts/bus-sqs': patch
---

A message whose handler outlasts its visibility timeout and then fails is no longer dead-lettered twice (#531). `SqsTransport` only copies a message to the dead letter queue while it still holds it. Otherwise it throws `SqsMessageNoLongerHeld`, which the bus logs, and SQS' next delivery of the message decides what happens to it. This needs no new permission.
