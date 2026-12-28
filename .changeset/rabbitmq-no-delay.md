---
'@node-ts/bus-rabbitmq': patch
---

`RabbitMqTransport` no longer waits for more data before it sends a small packet. On RabbitMQ 4.3, a message now takes about 1 ms from being sent to being handled, instead of about 32 ms, when a bus isn't busy (#372).
