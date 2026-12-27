---
'@node-ts/bus-azure-service-bus': patch
---

Warn when a message has been delivered as many times as the configured `maxDeliveryCount` allows (#437). If it can't be settled, such as while Service Bus throttles every retry, Service Bus dead-letters it without its failure. The `Could not settle message` warning has the delivery count too.

`AzureServiceBusOperationTimedOut` explains that a message whose retry timed out is delivered again at once.
