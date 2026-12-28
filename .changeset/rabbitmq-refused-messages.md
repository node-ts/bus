---
'@node-ts/bus-rabbitmq': patch
---

Messages that RabbitMQ can't take, or can't take again, don't hold up others (#419):

- A message is rejected as `refused` once RabbitMQ closes the channel with an error for it alone, or closes the connection with an error for it alone twice. When the connection is lost without an error, everything is sent again and nothing is rejected, however often that happens.
- A received message is retried and dead-lettered without its `messageId`, or any other property or header name, that isn't valid UTF-8 and is too long to send again.
