---
'@node-ts/bus-rabbitmq': patch
---

A bus whose service queue is missing, or can't be consumed from, now keeps sending and keeps trying to consume, however long that takes (#401). A missing queue no longer uses up `connectionRecovery.maxRetries`, which made every send throw `RabbitMqConnectionRecoveryFailed` until the bus was restarted if the connection was lost too. With `withAutoProvision()`, sends no longer hang after a reconnect when RabbitMQ refuses the topology, such as when the queue was recreated with other arguments. An error that names the queue is logged after each attempt to consume.
