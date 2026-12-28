---
'@node-ts/bus-azure-service-bus': minor
---

Add `@node-ts/bus-azure-service-bus`, an Azure Service Bus transport (#346).

- Each message is sent to a topic of its own, and each service receives from its own queue, which a subscription on every topic it handles forwards into. `resolveTopicName` maps message names to topics.
- Connect with a `connectionString`, or a `fullyQualifiedNamespace` and a `TokenCredential`, or pass your own `ServiceBusClient` and `ServiceBusAdministrationClient`.
- Messages are received `concurrency` at a time in peek-lock mode, with their locks renewed while they're handled (`lockDuration`, `maxAutoLockRenewalDurationInMs`). Messages being handled when the connection drops are still settled after it reconnects, and settling and stopping give up after a time limit when Service Bus can't be reached (`AzureServiceBusOperationTimedOut`). `bus.dispose()` closes the connection even if it doesn't answer, but leaves a client that you passed in open.
- Retries schedule a copy of the message after the recoverability policy's delay, with its own message id, once the original's lock is renewed. Dead-lettered messages use Service Bus' dead-lettering, with the failure metadata in a `bus-failure` application property, shortened to the room the message's own properties leave, and are forwarded to the shared dead letter queue.
- Application properties of types JavaScript has none for, such as a .NET `long` over 2^53, `Guid` or `decimal`, are read as strings, the same on every attempt.
- `bus provision` creates the topics, queues and subscriptions with the Manage right, and plans the Azure role assignments the service needs at runtime (`azure-rbac`). At startup the transport checks its queue with a peek, which only needs Listen, and its subscriptions and where they forward too with `verifySubscriptions`.
- Replies go straight to the requester's queue in the same namespace. `AzureServiceBusMessageTooLarge`, `AzureServiceBusTierNotSupported` and `AzureServiceBusConnectionNotConfigured` name the problem and the fix.
