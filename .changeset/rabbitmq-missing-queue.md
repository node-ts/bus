---
'@node-ts/bus-rabbitmq': patch
---

A bus whose service queue is missing, or can't be consumed from, now keeps sending and keeps trying to consume, however long that takes (#401). A missing queue no longer uses up `connectionRecovery.maxRetries`, which made every send throw `RabbitMqConnectionRecoveryFailed` until the bus was restarted if the connection was lost too. An error that names the queue is logged, then at most once a minute.

With `withAutoProvision()`, sends no longer all hang after a reconnect when RabbitMQ refuses the topology. Messages that only other services handle are sent. A message this service handles could be confirmed and then dropped, so it waits while a queue can't be found, such as while its node is down, and otherwise rejects with the new `RabbitMqTopologyRefused`, which names the queue and the fix, such as when the queue was recreated with other arguments. The same applies while the connection is kept, where such messages were lost before.

A message being handled when its queue is deleted is no longer lost if RabbitMQ then refuses the consumer.

If such a bus stops before its queue is back, what waits for the queue is given up on after 5 seconds. Sends reject with `RabbitMqTopologyRefused`, and messages waiting to be retried go to the dead letter queue instead of being lost.
