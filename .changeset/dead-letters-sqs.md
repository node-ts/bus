---
'@node-ts/bus-sqs': minor
---

`SqsTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. The credentials then also need `ReceiveMessage`, `DeleteMessage`, `ChangeMessageVisibility` and `GetQueueAttributes` on the dead letter queue, and `SendMessage` on the service queue.

A dead letter that's too large with its failure now keeps a shorter one, without the stack, so that it still says which service it's from. It used to lose all of it.
