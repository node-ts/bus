---
'@node-ts/bus-rabbitmq': minor
---

Failed messages are now retried after the delay that the bus' recoverability policy chooses, instead of straight away. They are held in durable `<queue>-retry-<n>ms` queues (14 of them, one per power of four from 64 ms), which `bus provision` declares with the service queue, and dead-lettered back to the service queue when the delay expires, with no broker plugin needed. A message can wait up to four times its delay. With `queueType: 'classic'`, the legacy `<queue>-retry` queue is still declared so that messages already in it drain (#285, #372).
