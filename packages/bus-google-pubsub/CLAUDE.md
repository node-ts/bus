# bus-google-pubsub

A Google Cloud Pub/Sub transport (`@google-cloud/pubsub` 6.5+). Read the root `CLAUDE.md` first.

## Modules

`GooglePubSubTransport` creates the others, and none of them call it back.

| File in `src`                                                     | What it owns                                                                                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `google-pubsub-transport.ts`                                      | The `Transport` methods, and what an error of a send means                                                                            |
| `google-pubsub-clients.ts`                                        | Google's clients, the project, and every request in progress, with its time limit                                                     |
| `google-pubsub-receiver.ts`                                       | The polls, reading ahead, and hiding a copy until it's due. `poll-health.ts` is its health, `worker-pace.ts` how fast the workers are |
| `google-pubsub-settler.ts`                                        | Acknowledging, renewing, and the copies that are retries and dead letters                                                             |
| `copy-destination.ts`                                             | Whether a queue has its subscription, so that a copy is kept                                                                          |
| `background-work.ts`                                              | Settling that workers don't wait for, up to a limit                                                                                   |
| `message-leases.ts`                                               | Until when each message is held                                                                                                       |
| `request-batcher.ts`                                              | Several messages in one request                                                                                                       |
| `google-pubsub-publisher.ts`                                      | Publishing, and `MessageNotSendable`                                                                                                  |
| `google-pubsub-topology.ts`, `resource-names.ts`                  | Names, settings, the plan and its roles. No I/O                                                                                       |
| `google-pubsub-provisioner.ts`, `google-pubsub-pruner.ts`         | Creating, updating, checking and deleting                                                                                             |
| `google-pubsub-dead-letters.ts`                                   | `bus failed`                                                                                                                          |
| `message-attributes.ts`, `assert-sendable.ts`, `limit-failure.ts` | Attributes, splitting values over 1,024 bytes, and what fits                                                                          |
| `delivery.ts`                                                     | Failed and abandoned counts from attributes and Pub/Sub's `deliveryAttempt`                                                           |

## Design

- **Unary `Pull`, not a stream.** A stream limits outstanding messages, and counts those hidden until a retry is due, so 1,000 waiting retries would stop a subscription. Measured with a backlog, it isn't faster until a subscription is warm.
- **Reading ahead**: each subscription has one poll that waits for one message. If that finds one quickly there's a backlog, and `returnImmediately` polls read ahead of the workers, more of them each time they're answered in full. Google answers with some of what it has after a second or so, so many small polls beat a large one. What's read ahead can be delivered twice, stranded by a stop or abandoned by a crash: run `google-pubsub-read-ahead.integration.ts`, the lease and crash suites and the real project after a change.
- **Careful mode**: once a message was abandoned, nothing is read ahead for 10 s and acknowledgements are awaited, and one that was abandoned twice is only handed out when nothing else is here. Otherwise its neighbours are abandoned with it until they're dead-lettered. No poll reads ahead while such a message waits here, or it would wait for as long as there's a backlog.
- **Acknowledgements run in the background** while it receives, up to 50, since each takes 50 ms. A killed process repeats that many and one for each worker, and with 25 a backlog was handled a third slower. Copies have a limit of their own, 200, or a few failures would hold up the workers. Anything that ends the transport must `flush()` them.
- **Every way for a message to leave this process calls `MessageLeases.end()`**, also when a copy fails, or its body stays in memory: `google-pubsub-memory.integration.ts`.
- **The generated `v1` clients, not `PubSub`'s own**, since only they can end a request. `close()` doesn't end calls, so abort each with a controller of its own first. Await `initialize()` before any call, or missing credentials become an unhandled rejection that ends the process.
- **A connection takes 100 requests at a time**, so polls have clients of their own, with one for 80 subscriptions, and `grpc.use_local_subchannel_pool` keeps them from sharing one with sends.
- **Don't lower `grpc.keepalive_time_ms`**: the emulator then disconnects.
- **A retry is a copy** on `<queue>.queue`, published before the original is acknowledged. Pub/Sub drops what's published to a topic without a subscription, so `CopyDestination` looks at the subscription before and after. Its looks count towards the project's quota, so they're shared and paced. Urgent ones go ahead of the pace, so what they add to it is limited. A message whose lease has ended is never copied (`GooglePubSubLeaseEnded`), or each delivery would make one more. `bus-due-at` says when it's due. The receiver hides it with one `modifyAckDeadline` of up to 600 s, which costs one delivery attempt, so `readDelivery` subtracts it. One that's received a second time before it's due is copied again. Only attributes from the service's own queue are believed.
- **Health**: a waiting poll that ends by its deadline doesn't prove anything, so the queue's next one is `returnImmediately`. Google takes 2.5 to 3.5 s to say that a queue is empty, so its limit is 15 s, not less.
- **Only the dead letter subscription has exactly-once delivery.** It's what tells `replay()` whether it still holds a message, and makes each acknowledgement take about 1 s. On the others Pub/Sub accepts an ack id that has expired, so `renewLease` can't tell that a message was delivered again.
- **Closing with a frozen broker**: gRPC ends its side of the socket and waits for the other. There's no way to destroy it, but it's unreferenced, so the process ends (`google-pubsub-transport-exit.integration.ts`). That's `leavesFrozenConnections` in the shared suite.

## Measured on Google Cloud, not in its docs

- Without the two grants of Google's own account, `deliveryAttempt` still counts. Only moving a message to the dead letter topic at `maxDeliveryAttempts` stops, with no error anywhere.
- A request of 10,000,000 bytes is refused, and it counts everything in it. Attribute names that begin with `goog` are refused in any case.
- A subscription whose topic was deleted reads as attached to `_deleted-topic_`, also once there's a new topic with that name.
- Creating a topic takes about 5 s, and a subscription 8 s.

- An acknowledgement or a publish takes about 50 ms. The first pull of a new subscription takes 3.3 s, and later ones 1 to 1.7 s.
- A pull that waits ends after 19.5 s without a message, whatever its deadline is.
- `modifyAckDeadline` on a deleted subscription fails the same way as with a wrong ack id, so only `GetSubscription` says that it's gone.

## Tests

- The emulator: `docker compose up -d pubsub`, or `PUBSUB_EMULATOR_HOST`. Tests default to `localhost:8085` and never to Google. Each file has a project of its own, which the emulator makes up.
- `real-project.integration.ts` is for a real project, and skipped without the environment variables that it names. Run it after changing the receiver, the settler or the clients. Never print the project, or commit its name.
- The shared suites' time limits are too short for a real project, where provisioning a service takes 30 to 40 s.
- Not verified by any test: that the roles in the plan are enough. That needs a second service account with only those.
