---
'@node-ts/bus-sqs': patch
---

Fix retry delays near 12 hours, which SQS refused, so the message came back after the queue's `visibilityTimeout` instead (#468). SQS counts its limit of 12 hours from when it delivered the message, so `SqsTransport` now cuts a longer delay to what's left of it, less 30 seconds. For a message from a Lambda event, delays are cut to 11 hours, 39 minutes and 30 seconds.
