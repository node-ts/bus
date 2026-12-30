---
'@node-ts/bus-rabbitmq': patch
---

A message sent just before the bus is disposed is no longer rejected because its exchange was still being checked, or the channel for sends was still being opened (#500). `RabbitMqTransport` now waits for that within the time it already had to close, and then sends the message.
