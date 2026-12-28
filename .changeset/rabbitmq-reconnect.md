---
'@node-ts/bus-rabbitmq': minor
---

The transport now reconnects with backoff when its connection or channel is lost, and resumes consuming. With `withAutoProvision()`, it declares its topology again too. Tune or disable it with the new `connectionRecovery` setting. When recovery gives up or is disabled, sending throws `RabbitMqConnectionRecoveryFailed` (#281).
