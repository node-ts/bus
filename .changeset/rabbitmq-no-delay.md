---
'@node-ts/bus-rabbitmq': patch
---

`RabbitMqTransport` no longer waits for more data before it sends a small packet (`noDelay`), so messages arrive sooner when a bus isn't busy (#372).
