---
'@node-ts/bus-rabbitmq': patch
---

A bus whose service queue is missing, or can't be consumed from, keeps sending and keeps trying to consume, however long that takes (#401). An error that names the queue is logged, then at most once a minute.

- A message being handled, or not read yet, when the service queue is deleted is retried or dead-lettered as usual, rather than lost with the queue (#372). A retry waits until the queue exists. If the bus stops first, it goes to the dead letter queue.
- With `withAutoProvision()`, a send of a message that this service handles waits while a queue can't be found, such as while its node is down, since RabbitMQ would confirm it and then drop it. When RabbitMQ refuses to declare the queues, such as after one was recreated with other arguments, the send rejects with the new `RabbitMqTopologyRefused`, which names the queue and the fix. Messages that only other services handle are sent.
- If such a bus stops before its queue is back, sends that wait for the queue reject with `RabbitMqTopologyRefused` after 5 seconds.
