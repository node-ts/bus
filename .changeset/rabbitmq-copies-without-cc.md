---
'@node-ts/bus-rabbitmq': patch
---

A message with a `CC` or `BCC` header, which another client can send, is no longer sent to those queues again each time it's retried or dead-lettered. The transport copies a message to do that, and RabbitMQ routed each copy there too. The copies now leave out both headers.
