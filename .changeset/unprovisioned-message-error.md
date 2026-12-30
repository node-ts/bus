---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': patch
'@node-ts/bus-azure-service-bus': minor
---

Say how to fix a send of a message whose topic or exchange wasn't provisioned (#483). The error names the message and says to add it to `withSentMessages()` and run `bus provision`.

The errors are the same ones as before, so code that checks for them keeps working. RabbitMQ and Azure Service Bus reject with `ResourcesNotProvisioned`, which now has the message's name in `messageName`. SQS rejects with SNS' `NotFoundException`, or with its `AuthorizationErrorException` when the service isn't allowed to publish to the topic, and Azure Service Bus with the client's `UnauthorizedAccess` error when it isn't allowed to send. Those have the explanation added to their message. A refusal doesn't say that the topic is missing, only that it can be.
