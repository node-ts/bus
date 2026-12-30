---
'@node-ts/bus-rabbitmq': patch
---

A service on RabbitMQ 3.13 receives again after its quorum queue was deleted and declared again within about 50 ms, such as by a script (#446). RabbitMQ doesn't tell the service that its consumer is gone, so it used to receive nothing until it was restarted, without an error. The transport now consumes again whenever nothing has arrived for about 30 seconds, or sooner if messages are waiting. It needs no provisioning and no new permission.
