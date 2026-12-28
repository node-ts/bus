---
'@node-ts/bus-rabbitmq': patch
---

`RabbitMqTransport` no longer loses messages it was handling or hadn't read yet if its service queue is deleted, and its connection is then lost before they're settled. They're now retried or dead-lettered as usual, instead of being left for RabbitMQ to deliver again from a queue that no longer exists (#372).
