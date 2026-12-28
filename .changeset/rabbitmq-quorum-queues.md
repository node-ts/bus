---
'@node-ts/bus-rabbitmq': minor
---

**Breaking:** `RabbitMqTransport` now declares quorum queues by default. RabbitMQ can't change the type of a queue, so provisioning a service that already has classic queues throws `RabbitMqQueueMismatch`, and changes nothing. To upgrade, set `queueType: 'classic'`, which keeps the queues it has. Services with quorum queues don't declare the legacy `<queue>-retry` queue (#372).
