# bus-nats

A NATS JetStream transport on `@nats-io/transport-node` and `@nats-io/jetstream` 3. Read the root `CLAUDE.md` first. What users see is in `docs/transports/nats.md`.

- **Streams** (`src/nats-topology.ts`, `src/nats-names.ts`): `<prefix>-messages` (interest), `<prefix>-queue-<queue>` (work queue, with scheduled messages) and `<prefix>-dead-letters` (limits, no consumer). The queue's consumers are called `<queue>`, but `<prefix>-<queue>` in a stream that others manage, or two environments that share it would take each other's messages.
- **Names are encoded as `=XX`**, not `%XX`: NATS 2.12 can't deliver or ack the messages of a consumer with a `%` in its name.
- **Settling** (`src/nats-settler.ts`): a retry, set-aside or dead letter is a confirmed copy, then an ack. Its `msgID` is `<stream>:<seq>:<time>` of the message, so a message that's delivered again because its ack was lost isn't copied twice. Copies drop every `Nats-*` header, since some act on a stream (`Nats-Rollup`, `Nats-Schedule-Next`). `-NAK` isn't used: it can't tell a failed attempt from an abandoned delivery.
- **Receiving** (`src/nats-receiver.ts`, `src/nats-subscription.ts`): one `fetch()` per consumer for as many messages as there are reads. Only one of the consumers may have any, so more can arrive than are read: those are held and renewed, then put back after one lease. A 503 doesn't prove that a consumer is missing, so ask `consumers.info()`.
- **Requests** (`src/nats-connection.ts`): what the client is given while it's disconnected is lost, so wait with `untilUsable()`. Many errors pass by themselves (`mayPass()`), such as while a cluster elects a leader. `streams.getMessage()` answers 10057 for a missing message when deleting it, not 10043.
- **Pruning** (`src/nats-pruner.ts`): taking a subject away from a consumer deletes its unread messages, so one that may have any is never removed (`NatsMessagesUnread`). If it can't be told, it isn't removed either. A consumer without subjects receives the whole stream, so the last one deletes the consumer.
- **A return address is chosen by the sender**, and is part of a subject, so an error that names a subject of `<prefix>.queue.*` hides it (`explain()`).
- **Permissions:** the integration test records the subjects that a bus uses with `src/test/recording-proxy.ts`, and compares them with `runtimePermissions`, since a server only enforces those in its configuration file.

## Tests

Integration tests need NATS at `nats://localhost:4222` (`NATS_URL`): `docker compose up -d --wait nats`. Each run has a random `prefix` and deletes only its own streams. CI runs them on the newest NATS and on 2.12.4, the oldest that works.
