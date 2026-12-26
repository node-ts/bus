---
'@node-ts/bus-rabbitmq': minor
---

**Breaking:** `RabbitMqTransport` waits for RabbitMQ to confirm each message, and sends messages as persistent by default (#368). A send used to resolve before the broker had the message, so one could be lost when the connection dropped, even with `withOutbox()`.

- **Breaking:** `persistentMessages` defaults to `true`. Existing queues don't change.
- **Breaking:** A send, publish or reply resolves once RabbitMQ confirms it. If the connection is lost first, the message is sent again with the same `messageId`. While RabbitMQ has a memory or disk alarm, sends wait for it to clear.
- **Breaking:** A send rejects with the new `RabbitMqMessageNotConfirmed` when RabbitMQ refuses the message, or when the bus is disposed first. When one message makes RabbitMQ close the connection, only that one is rejected.
- **Breaking:** A message can have at most 56 KB of headers, its attributes included. One close to 64 KB couldn't be retried or dead-lettered, and one over it closed the connection.
- **Breaking:** A reply to a queue that doesn't exist throws `EndpointNotFound`. It used to be dropped.
- **Breaking:** `droppedHeaders` is a reserved header name. On a dead letter it names the headers that were left out because they didn't fit.
- `dispose()` returns within about 21 seconds when RabbitMQ stops answering. It used to wait until RabbitMQ was back.
- Messages are sent on a channel of their own, so one that RabbitMQ refuses no longer repeats the messages being handled, and sends carry on when the connection is lost while the service queue is missing.
