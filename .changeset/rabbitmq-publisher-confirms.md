---
'@node-ts/bus-rabbitmq': minor
---

**Breaking:** `RabbitMqTransport` waits for RabbitMQ to confirm each message, and sends messages as persistent by default (#368). A send used to resolve before the broker had the message, so one could be lost when the connection dropped, even with `withOutbox()`. A retried or dead-lettered message is now only acked once RabbitMQ confirms its copy.

- **Breaking:** `persistentMessages` defaults to `true`. Existing queues don't change.
- **Breaking:** A send, publish or reply resolves once RabbitMQ confirms it. If the connection is lost first, the message is sent again with the same `messageId`. While RabbitMQ has a memory or disk alarm, sends wait for it to clear.
- **Breaking:** A send rejects with the new `RabbitMqMessageNotConfirmed` when RabbitMQ refuses the message, or when the bus is disposed first. When one message makes RabbitMQ close the connection, only that one is rejected.
- **Breaking:** A message can have at most 56 KB of headers, its attributes included. One close to 64 KB couldn't be retried or dead-lettered, and one over it closed the connection.
- **Breaking:** A reply to a queue that doesn't exist throws `EndpointNotFound`. It used to be dropped.
- **Breaking:** `droppedHeaders` and `deadLetterPending` are reserved header names. On a dead letter, `droppedHeaders` names the headers that were left out because they didn't fit.
- **Breaking:** Copies of retried and dead-lettered messages are always persistent, and leave out the original's `userId` and `expiration`. RabbitMQ refused the copy of a message from another user, and a sender's `expiration` removed its dead letter from the queue.
- A message that the dead letter queue refuses, such as when it's missing or full, waits in a retry queue and is tried again every 30 seconds without its handler running. It used to be lost. When a retry queue is missing, the message is retried from the back of the service queue.
- `dispose()` waits until RabbitMQ confirms what handlers sent, however long an outage or alarm lasts, and logs a warning every minute. With `withOutbox()` it leaves stored messages for another instance after 5 seconds.
- The transport reconnects when RabbitMQ closes a connection or channel just as it opens. It used to keep the closed one, and nothing was sent or received until a restart.
- Messages are sent on a channel of their own, so one that RabbitMQ refuses no longer repeats the messages being handled, and sends carry on when the connection is lost while the service queue is missing.
