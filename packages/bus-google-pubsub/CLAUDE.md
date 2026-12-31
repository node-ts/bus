# bus-google-pubsub

A Google Cloud Pub/Sub transport (`@google-cloud/pubsub` 6.5+). Read the root `CLAUDE.md` first.

## Modules

`GooglePubSubTransport` creates the others, and none of them call it back.

| File in `src`                                                     | What it owns                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `google-pubsub-transport.ts`                                      | The `Transport` methods, and what an error of a send means                                                        |
| `google-pubsub-clients.ts`                                        | Google's clients, the project, and every request in progress, with its time limit                                 |
| `google-pubsub-receiver.ts`                                       | The polls, the messages no worker has taken yet, and hiding a copy until it's due. `poll-health.ts` is its health |
| `google-pubsub-settler.ts`                                        | Acknowledging, renewing, and the copies that are retries and dead letters                                         |
| `google-pubsub-publisher.ts`                                      | One message in each request, and `MessageNotSendable`                                                             |
| `google-pubsub-topology.ts`, `resource-names.ts`                  | Names, settings, the plan and its roles. No I/O                                                                   |
| `google-pubsub-provisioner.ts`, `google-pubsub-pruner.ts`         | Creating, updating, checking and deleting                                                                         |
| `google-pubsub-dead-letters.ts`                                   | `bus failed`                                                                                                      |
| `message-attributes.ts`, `assert-sendable.ts`, `limit-failure.ts` | Attributes, splitting values over 1,024 bytes, and what fits                                                      |
| `delivery.ts`                                                     | Failed and abandoned counts from attributes and Pub/Sub's `deliveryAttempt`                                       |

## Design

- **Unary `Pull`, not a stream.** A stream limits outstanding messages, and counts those hidden until a retry is due, so 1,000 waiting retries would stop a subscription. A poll only runs while a worker waits for a message.
- **The generated `v1` clients, not `PubSub`'s own**, since only they can end a request. `close()` doesn't end calls, so abort each with a controller of its own first. Await `initialize()` before any call, or missing credentials become an unhandled rejection that ends the process.
- **A connection takes 100 requests at a time**, so polls have clients of their own, with one for 80 subscriptions, and `grpc.use_local_subchannel_pool` keeps them from sharing one with sends.
- **Don't lower `grpc.keepalive_time_ms`**: the emulator then disconnects.
- **A retry is a copy** on `<queue>.queue`, published before the original is acknowledged. `bus-due-at` says when it's due. The receiver hides it with one `modifyAckDeadline` of up to 600 s, which costs one delivery attempt, so `readDelivery` subtracts it. One that's received a second time before it's due is copied again. Only attributes from the service's own queue are believed.
- **Health**: a waiting poll that ends by its deadline doesn't prove anything, so the queue's next one is `returnImmediately`. Google takes 2.5 to 3.5 s to say that a queue is empty, so its limit is 15 s, not less.
- **Only the dead letter subscription has exactly-once delivery.** It's what tells `replay()` whether it still holds a message, and makes each acknowledgement take about 1 s. On the others Pub/Sub accepts an ack id that has expired, so `renewLease` can't tell that a message was delivered again.
- **Closing with a frozen broker**: gRPC ends its side of the socket and waits for the other. There's no way to destroy it, but it's unreferenced, so the process ends (`google-pubsub-transport-exit.integration.ts`). That's `leavesFrozenConnections` in the shared suite.

## Measured on Google Cloud, not in its docs

- Without the two grants of Google's own account, `deliveryAttempt` still counts. Only moving a message to the dead letter topic at `maxDeliveryAttempts` stops, with no error anywhere.
- A request of 10,000,000 bytes is refused, and it counts everything in it. Attribute names that begin with `goog` are refused in any case.
- A subscription whose topic was deleted reads as attached to `_deleted-topic_`, also once there's a new topic with that name.
- Creating a topic takes about 5 s, and a subscription 8 s.

## Tests

- The emulator: `docker compose up -d pubsub`, or `PUBSUB_EMULATOR_HOST`. Tests default to `localhost:8085` and never to Google. Each file has a project of its own, which the emulator makes up.
- `real-project.integration.ts` is for a real project, and skipped without the environment variables that it names. Run it after changing the receiver, the settler or the clients. Never print the project, or commit its name.
- The shared suites' time limits are too short for a real project, where provisioning a service takes 30 to 40 s.
- Not verified by any test: that the roles in the plan are enough. That needs a second service account with only those.
