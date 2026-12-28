---
'@node-ts/bus-rabbitmq': minor
---

`RabbitMqTransport` now counts deliveries that ended without the message being settled, because the process stopped or lost its connection, so the bus dead-letters a message that never finishes after 10 of them (see `withAbandonedMessageLimit()`). Stopping the bus counts a message that wasn't handled once at most, so use a limit of 2 or more. `abandonedDeliveries`, `x-delivery-count` and `x-acquired-count` are now reserved header names (#372).
