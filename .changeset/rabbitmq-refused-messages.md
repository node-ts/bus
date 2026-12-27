---
'@node-ts/bus-rabbitmq': patch
---

Messages that RabbitMQ can't take, or can't take again, no longer hold up others (#419):

- A message is rejected as `refused` once RabbitMQ closes the channel with an error for it alone, or closes the connection with an error for it alone twice. When the connection is lost without an error, everything is sent again and nothing is rejected, however often that happens. Messages to a queue that never confirms don't slow this down.
- A received message is now retried and dead-lettered without its `messageId`, or any other property or header name, that isn't valid UTF-8 and is too long to send again. Every copy of it used to fail, so its handler ran again for ever.
