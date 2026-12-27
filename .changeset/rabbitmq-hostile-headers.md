---
'@node-ts/bus-rabbitmq': patch
---

A message with headers that only another client sends is now retried and dead-lettered like any other (#414):

- An `x-death` header that isn't a list of the broker's records, or a `failedAttempts` that isn't a finite number, is ignored when counting attempts. It threw, or counted `NaN` attempts, so the message was never dead-lettered.
- A header that can't be sent again, such as `NaN`, a table nested more than 100 levels deep or one with a `!` key, is left out of retries and dead letters and named in `droppedHeaders`. It made every copy of the message fail.
