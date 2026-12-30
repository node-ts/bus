---
'@node-ts/bus-rabbitmq': minor
---

`RabbitMqTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. RabbitMQ deletes a message that's taken and put back too often. Before RabbitMQ 4.3 each look counts, so it reads the limit through `managementUrl` first, and refuses a queue where looking could delete dead letters.
