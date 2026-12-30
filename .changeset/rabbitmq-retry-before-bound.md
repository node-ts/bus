---
'@node-ts/bus-rabbitmq': patch
---

A retry is no longer lost when a deleted service queue is provisioned again while the bus runs (#507). `bus provision` declares the queue before it binds it, and RabbitMQ dropped a retry that fell due in between, or with quorum queues delivered it 3 minutes later. For 10 seconds after the queue is back, `RabbitMqTransport` now sends retries with a shorter delay straight to the queue once they're due, which works before it's bound.
