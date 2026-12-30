---
'@node-ts/bus-rabbitmq': patch
---

A retry is no longer lost when a deleted service queue is provisioned again while the bus runs (#507). `bus provision` declares the queue before it binds it, and RabbitMQ dropped a retry that fell due in between, or with quorum queues delivered it 3 minutes later. A retry that would fall due within 10 seconds of the queue's return now waits in its retry queue until they're over, so one with a short delay can arrive up to 10 seconds late. The same goes for messages that weren't handled yet when the bus stops. Other retries keep their delay.
