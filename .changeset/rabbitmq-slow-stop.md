---
'@node-ts/bus-rabbitmq': patch
---

A bus on RabbitMQ no longer loses messages when it stops after its service queue was deleted and RabbitMQ is slow to answer. It gave up on moving them to the dead letter queue 5 to 10 seconds after it began to stop, though nothing else had them, and logged that they would be delivered again. It now waits for as long as `dispose()` waits for the broker, 25 seconds. It also keeps messages that it had received but not read, even if it already receives from a new queue. If it has to give up, or has reached `connectionRecovery.maxRetries`, it logs an error with the id of each message that may be lost.
