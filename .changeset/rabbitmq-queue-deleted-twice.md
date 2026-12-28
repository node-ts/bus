---
'@node-ts/bus-rabbitmq': patch
---

Without `withAutoProvision()`, a message being handled is no longer lost when it's retried after its service queue was deleted, declared again and then deleted a second time before RabbitMQ accepted a consumer. The retry now waits until the queue exists, or goes to the dead letter queue if the bus stops first (#372).
