---
'@node-ts/bus-rabbitmq': patch
---

The transport now consumes again when RabbitMQ cancels its consumer, such as when the service queue is deleted, instead of silently receiving nothing until the bus is restarted. It backs off as set by `connectionRecovery`, and logs an error naming the queue while it's missing. Stopping the bus now cancels the consumer and returns prefetched messages to the queue straight away (#369).
