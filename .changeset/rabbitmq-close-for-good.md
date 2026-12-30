---
'@node-ts/bus-rabbitmq': patch
---

A process no longer keeps running if the bus' time to close was up while its RabbitMQ connection was closing (#383). The transport took the connection for lost and connected again.
