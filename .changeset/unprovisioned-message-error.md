---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': patch
'@node-ts/bus-azure-service-bus': minor
---

Say how to fix a message whose topic or exchange wasn't provisioned (#483). Sending one rejects with a `ResourcesNotProvisioned` that says that the transport "can't send" the message, by name, and whose `help` says to add it to `withSentMessages()`. The name is also in its new `messageName`.

On SQS, sending one used to reject with SNS' own `NotFoundException`, or with its `AuthorizationErrorException` when the service has the policy that `bus provision` prints. On Azure Service Bus, a send that isn't allowed used to reject with the client's `UnauthorizedAccess` error. All of them are now a `ResourcesNotProvisioned`, with the original error as the `cause`. If your code checks for one of those, check the `cause`.
