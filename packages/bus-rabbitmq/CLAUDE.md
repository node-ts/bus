# bus-rabbitmq

A RabbitMQ transport (amqplib), for RabbitMQ 3.13 and 4.x. Read the root `CLAUDE.md` first.

## Modules

Each piece of state is written by one class, and the others ask it. Calls go down this list, never up, other than the two interfaces the publisher implements: `RabbitMqConnectionWatcher` and `HeldMessages`.

| File in `src`                    | What it owns                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| `rabbitmq-transport.ts`          | The `Transport` methods, the wiring, and the order of connecting and stopping                     |
| `rabbitmq-consumer.ts`           | The channel it consumes on, the one consumer, the messages that weren't read, and recovering them |
| `rabbitmq-delivery-check.ts`     | When the consumer has been idle for long enough to check that the broker still delivers to it     |
| `rabbitmq-message-copier.ts`     | Retries, dead letters, and messages that weren't read and can't be returned                       |
| `rabbitmq-dead-letter-reader.ts` | Listing, replaying and removing dead letters, and the checks that looking can't delete any        |
| `rabbitmq-publisher.ts`          | Every send, on a confirm channel that `open-publish-channel.ts` opens                             |
| `rabbitmq-service-queue.ts`      | Whether the service queue may be missing, getting it back, and what happens to messages meanwhile |
| `rabbitmq-topology-keeper.ts`    | Declaring and checking exchanges and queues, and which are known to exist                         |
| `rabbitmq-deliveries.ts`         | The channel each message was received on, and settling it there                                   |
| `rabbitmq-connection.ts`         | The connection, whether it's closing or given up on, and the waits between recovery attempts      |
| `stop-period.ts`                 | How long work gets once the transport stops                                                       |

Without state: `rabbitmq-topology.ts` (names, arguments and the plan), `rabbitmq-message-format.ts` (bus messages to and from AMQP, with `assert-sendable.ts`, `copy-headers.ts` and `headers-size.ts`), `rabbitmq-binding-pruner.ts` with `rabbitmq-management-client.ts` (`prune()`), `rabbitmq-limits.ts` (the time limits that tests shorten) and `broker-error.ts` (telling the broker's errors apart).

A retry goes `returnMessage` → `copier.retry` → `copyBack` → `copyThenAck` → `topology.ensureRetryQueue` → `publisher.publishCopy`, which asks `serviceQueue.refusalFor` just before writing → the broker's confirm → `deliveries.settle` acks the original. A set-aside goes `setAside` → `copier.setAside` → `copyBack`, and on the same way: only the counts in its headers differ.

## When the service queue may be missing

RabbitMQ confirms a message whose exchange has no queue bound to it, and then drops it. `mandatory` doesn't catch that if another service's queue is bound. **`RabbitMqServiceQueue` alone decides what to do about it**; don't add a condition on the queue anywhere else. The rule is in its JSDoc and `refusalFor()`. Why it's like that:

- A 404 can pass by itself (a classic queue whose node is down), so messages wait. 403, 405 and 406 need somebody to act, so sends are rejected with `RabbitMqTopologyRefused`.
- Sends only wait or reject with `withAutoProvision()`, since the bus otherwise doesn't know what's bound, and may lack the permission to declare it. Retries always wait once the queue is known to be missing: they come back through the queue's exchange, so with no queue they'd be dropped. While it's consumed from, the queue is there.
- A queue that's back may not be bound yet, since `provision()` binds it after declaring it, and nothing in AMQP tells. A retry that falls due by then would be dropped by a classic retry queue, and wait 3 minutes in a quorum one. So `delayUntilBound()` lengthens a delay that would end within 10 s of the queue's return (#507). Don't have the retry wait in the process instead, to go through the default exchange once it's due: a crash would lose it, and it would hold a concurrency slot. A bus that first starts before the queue is bound can't tell, and delaying the retries of every start for that isn't worth it.
- When the transport stops, a retry that waits is dead-lettered. A `nack` to a deleted queue loses the message without an error.
- Messages that weren't read are copied only if the broker cancelled their consumer. If its last answer was that the queue is unavailable, it still has them, so a copy would be another message. A declare can't tell a queue that's back from a new one, after its node was removed (`forget_cluster_node`), so then the queue is checked before it's declared.
- RabbitMQ only reports a deleted queue to its consumers. Without one, as while stopping, or while the broker refuses the consumer, it's only noticed by the next check (`restore`), and a retry whose delay ends before that is lost.

## Rules that must hold

**Channels**

- The broker closes a channel for any refused request, which abandons every message received on it. So check, declare and consume on a channel where that does no harm: `openCheckChannel()`, or a new one for a consumer (`consumeOnNewChannel`), which only replaces the old one once it's accepted. Never declare or consume in `reopenChannel` (#401).
- Settle a message on the channel it came from. An ack on another makes the broker close that one. A replaced channel stays open until its messages are settled.
- Every channel and connection needs an `error` listener before its first request, or an error crashes the process. A channel can close in the same read as its last reply, so listen for `close` first too, and check after the last.
- amqplib's `channel.close()` never settles if the connection is blocked, or lost meanwhile. Give every wait for it a limit (`settleBy`), or don't wait (`abandonChannel`).
- A connection has 2,047 channels, so sends share one check per exchange.
- `ensureExchange` takes the message's name, so that a missing exchange's `ResourcesNotProvisioned` names the message. `findMissingMessageTopics` declares each exchange passively.

**Sending**

- A send only resolves on its confirm. What's written may still be in the process' buffers.
- An ordinary send has no time limit, even after `stop()`: a workflow's state is already saved, and nothing would send its message again. Only stored messages have one (`timeoutMs`), and are never written after it.
- `close()` still writes an ordinary send whose exchange check, or the channel it needs, is in progress, within its time limit. It doesn't wait for either once the connection is lost or blocked.
- What's unconfirmed when a channel is lost is sent again, with the same `messageId`, ahead of the rest.
- Only a close with a numeric `code` can be because of a message (`'ECONNRESET'` isn't one, and 320 is an operator). Then what was unconfirmed is sent in groups of 16 with a `basic.qos` after each. The broker handles a channel's requests in order, so an answer means it accepted the group, even if a queue never confirms it. A message alone is refused after one channel error, or two connection errors, since something else on the connection can cause one of those.
- While the connection is blocked (an alarm), stored messages and copies are held back, or they'd arrive as well as what's sent in their place. Closing it would lose what was written, so `dispose()` waits. amqplib emits no `unblocked` when a blocked connection is lost.
- Returns have no delivery tag, so two mandatory messages with the same routing key and `messageId` are never unconfirmed together.
- An error thrown in a confirm callback or a `return` listener becomes a channel error.

**Retries and dead letters**

- The original is only acked once a copy is confirmed (`copyThenAck`). A copy whose original can't be acked any more isn't sent, since the broker delivers it again.
- A `nack` puts a message at the head of the queue, where at concurrency 1 it holds up everything else. So it's the last resort, after the back of the service queue.
- Copies have no time limit, since giving up would run the handler again without counting an attempt. Stopping only ends the wait, and a late confirm still acks. It doesn't end it for a message whose queue was deleted (`takesBack`): nothing else has that one, so it waits until bus-core's time to close is up. `stop()` starts those copies as soon as it has sent the cancel, since a slow broker may not confirm that in time.
- `failedAttempts` is our header. For messages returned by earlier versions, it falls back to `x-death` on the legacy retry exchange. A sender can set either to anything.
- `deadLetterPending` marks a dead letter that waits, and its value is the `failedAt` of its failure, not `true`. An older version would copy `true` to its own dead letter, and every replay would go straight back to the dead letter queue.
- Retry queues are per power of four from 64 ms (`retry-delay.ts`), since a TTL only expires at the head of a queue. More would let a message wait less behind a longer one, but on 3.13 each quorum queue reserves three file handles, and the broker hangs when it runs out.

**Looking at dead letters** (#381, `rabbitmq-dead-letter-reader.ts`)

- A quorum queue deletes a dead letter that's returned more often than its limit allows, and a policy can lower that without AMQP showing it. Before 4.3 every return counts, so the limit is read from the management API and has to be 1,000 or more. From 4.3 a `nack` doesn't count, but a closed channel does.
- **To put messages back on a quorum queue: cancel the consumer, wait for the answer, `nack`, and only then close.** Without the cancel, the broker delivers them to it again, and closing the channel counts for all of them. A list of one deleted 50 dead letters at the 21st look.
- **Someone else must see a consumer for as long as one holds dead letters**, or they take the rest for all there are. A quorum queue counts a cancelled consumer until it holds nothing, but a classic one doesn't. So there, close the channel with its consumer: that returns everything at once. Which type it is shows in the count after a cancel, as the management API may not be configured. A new block's consumer starts before the last one is cancelled.
- Look past the ack before saying that a message was replayed: an ack on a channel that has closed does nothing, and shows no error. A passive declare on the same channel is answered by the queue's leader, so it proves that the queue has it. `prefetch` is answered by the connection's node: when a leader died, 20 acks passed for done. A classic queue can still forget acks in a crash, which the docs say.
- `read` is `incomplete` when someone else consumes, fewer were found than counted, or one that came meanwhile was delivered before. A broker that doesn't answer is an error (`RabbitMqDeadLettersInterrupted`), also while messages are put back.
- From 4.3, a queue goes on from the `x-delivery-count` of a message that the broker moved, so it can't be told from one that a sender made up. `assertMayReturn` obeys every one, since ignoring it could delete a message.
- Blocks start small, since nobody knows how large the messages are. Only delivery tags are kept.
- A copy leaves out `CC` and `BCC` (`copy-headers.ts`), or the broker would also send it there.

**Deliveries that didn't finish** (#372). bus-core decides what they lead to; the transport only reports `abandonedDeliveries` and implements `setAside`.

- Quorum queues count them: in `x-acquired-count` from 4.3, and `x-delivery-count` before. The broker leaves the other as the sender set it, so the consumer drops that by the broker's version. Classic ones only say `redelivered`, so a redelivered message is replaced by a copy with one more in our `abandonedDeliveries` header, and the copy is what's handled.
- Every return raises the broker's count, those of `stop()` included. So `stop()` copies an unread message that was counted before, instead of returning it, or a service that restarts often would have healthy messages dead-lettered. One return can't be avoided, which is why the limit has to be 2 or more.
- Copies never have the broker's headers (`isBrokerHeader`). On 3.13, a retry with the `x-death` of the delivery limit is dropped as a dead-letter cycle, without an error.

**Headers**

- amqplib encodes headers into a 64 KiB buffer and silently cuts off the rest, and the broker then closes the connection. `sizeOfHeaders` must never return less than amqplib's size. Sends are limited to `MAX_SENT_HEADERS`, which leaves 8 KiB for what a copy adds.
- Other clients can send headers amqplib decodes but can't encode (NaN, deep tables, a `!` key, names that aren't UTF-8). Copies leave them out, or the message could never be settled.
- Add any header the transport writes to `RESERVED_HEADERS`.

**Topology**

- A queue's arguments can't change: declaring it with others fails with a 406. So with `classic`, keep `<queue>-retry` (an exchange, and a queue with a 1 ms TTL), though nothing sends to it: the service queue's `x-dead-letter-*` arguments point at it. Quorum queues don't have it.
- The service queue is declared first, so that a mismatch changes nothing. The 406 names whichever argument differs, so the keeper declares the other type to find out what's there. Never suggest deleting a queue that may hold messages.
- The dead letter queue may be another service's, of either type, so it's only declared if a passive declare doesn't find it.
- Every definition has `x-queue-type`, `classic` included: the default type of a virtual host can be quorum.
- Quorum retry queues need `x-dead-letter-strategy: at-least-once` with `x-overflow: reject-publish`, and never a classic queue in front of a quorum one: what falls due while the broker is down is lost.
- `x-delivery-limit` must be a number. On 3.13, `-1` drops a message at its first redelivery, and on 4.x the default is 20. The dead letter queue needs one too, or looking at a dead letter 21 times deletes it.
- The plan and the declares use the same definitions, so tools that declare from the plan get identical queues.
- RabbitMQ 4.3.1 needs `read` permission for a passive declare, so `runtimePermissions` covers what's checked.
- `prune()` can't tell a hand-made binding of the bus' shape from its own; only `keep` saves it. It unbinds on a channel each, since the broker closes one whose unbind it refuses.

**Health**

- Each class keeps its own `problem`, and `connectionHealth()` returns the first of the connection's, the consumer's and the publisher's. The consumer has one until the broker has accepted it, and after a cancel until it consumes again. The publisher has one while the broker blocks the connection.
- Only `maxRetries` running out, or recovery being off, is `failed`. The consumer's recovery never is, since it never gives up.
- A broker that vanishes is only noticed by its missed heartbeats, about three minutes with the default of 60 s. The shared tests set `heartbeat=2`.

## Easy mistakes

- Awaiting something in `stop()` or `dispose()` that a frozen or blocked broker never answers. Every wait needs a limit, and `dispose()` must abort the sockets (`destroy`), which amqplib leaves open.
- Reading `stopPeriod.signal` once and keeping it. `start()` replaces it, and can run while `stop()` still does.
- Logging that a waiting dead letter is kept. RabbitMQ drops it silently if the service queue is full with `reject-publish` when the wait ends.
- Taking `maxRetries` for a limit on the consumer. It only covers the connection and its channels; `recover` never gives up, since sends still work and nothing would show that receiving had stopped.
- Keeping an open connection that amqplib missed closing: it only listens a moment after opening it, so `assertConnectionOpen` makes a round trip first.

## Known limits

- **With classic queues, a broker crash or clean restart can lose a retry that has just fallen due** (#419): they dead-letter without confirms.
- With quorum queues, a retry the broker can't move, since the service queue is missing or still starting, is only tried again after 3 minutes. That's common when a broker with many busy queues starts. On 3.13, a retry queue can start before any exchange is there, the default one included, so where it dead-letters to makes no difference. Only a broker setting avoids it. What was tried instead (#446):
  - **A classic landing queue, bound to `<queue>` instead of the service queue:** while its node is down, every retry waits for it, and then for the same 3 minutes.
  - **One that's only used on its own node** (`x-local-random`, with an alternate exchange): loses what's in it if the node is lost while the service is stopped.
  - **Any other binding of `<queue>`:** an older instance with `withAutoProvision()` binds the service queue again, and every retry arrives twice.
  - **Holding retries in the transport until they're due:** if its host disappears, they wait for the heartbeat, about 3 minutes.
- Consuming from a quorum queue while it's being deleted can make the broker close the whole connection (541), where a classic one closes the channel (404). So a message whose consumer was cancelled is copied even once its channel is lost (`takesBack`).
- On 3.13, a quorum queue that's deleted and declared again within about 50 ms doesn't cancel its consumers (once in 66 tries on 4.3). They look alive but get nothing. The queue's length doesn't show it on a quiet service, since the broker counts up to `concurrency` messages as delivered to the lost consumer. So on 3.13, `checkDelivery` replaces any consumer that's been idle for a while. On 4.x it only does so if messages wait, so a lost consumer with fewer than that isn't noticed.
  - **The check acts on healthy consumers too, so it may only do what can't harm one.** It never declares, holds up sends or logs that nothing is received. It also doesn't warn, since messages can wait for another reason, such as a single active consumer. The old consumer stays `current` until the broker accepts the new one. Only a 404 for the queue is treated as a lost consumer (`checkDelivery`), and starts a recovery.
  - The old consumer is cancelled before its channel is closed, so a message on its way still arrives. What's left is the millisecond or so in which a quorum queue cancels it: RabbitMQ itself returns what the queue gave it then, which counts as a delivery. No order of requests avoids that.
- A message that the broker accepts, and only then closes the connection for, would be sent again forever. Neither 3.13 nor 4.3 did that with any message tried (#419).
- A quorum queue without a majority holds up the whole channel for 65 s per publish.

## Tests

- They need a broker: `docker compose up -d rabbitmq`, or `RABBITMQ_URL` and `RABBITMQ_MANAGEMENT_URL`. `rabbitmq-interrupt-signals.integration.ts` needs Postgres too (`POSTGRES_URL`).
- `src/test/tcp-proxy.ts` sits between the transport and the broker, to lose, hold back or change bytes and inject frames, which CI can't cause any other way. `src/test/fake-broker.ts` is for what depends on timers, or a broker can't be made to do.
- CI has no cluster, so the 404 of a queue whose node is down is only faked. Check changes to it on a real one: declare the queue on one node, connect the bus to another, stop the first and drop the connection.
- On a quorum queue, `messageCount` can be 0 before an unconfirmed message has been written, and deleting the queue then loses it. So wait for the confirm of what a test sends, before counting.
- Buses that handle the same message type get each other's messages, since test files share a broker. Give a file its own message types.
- 3.13 needs more file handles than containers get. See `test-rabbitmq` in `.circleci/config.yml`.
- Empty a full queue with a purge. RabbitMQ confirms what's in a queue when that's deleted, so a message can be lost with it.
- Shorten a time limit with `withLimits(configuration, { stopTimeoutMs: 100 })`. Don't in a test that the transport waits for confirms: on CI, 500 of them can take over 200 ms (#500).
