---
'@node-ts/bus-core': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-mongodb': minor
'@node-ts/bus-test': minor
---

Send stored replies separately from other stored messages (#402), so replies that can't be delivered, such as to a queue that doesn't exist or can't be reached, never pause or hold up messages sent with `deliverAfter` or `deliverAt`, or by the transactional outbox. A stored reply that fails to send is kept and tried again each time its lease ends, up to 5 minutes apart, and doesn't pause other replies. Failures are logged as one warning a minute at most, with how many there were, or as one error a minute for replies to addresses the transport doesn't send to. After a transaction is committed, replies are sent once the other messages are sent and deleted from the store, so one that fails or hangs doesn't hold them back, or have them sent again if the process stops.

A stored message of any kind that's sent after its 10 second timeout is now deleted, rather than sent again each time its lease ends.

- `Persistence.claimDueOutgoingMessages` takes one `ClaimOutgoingMessagesOptions` object, `{ limit, leaseMs, maxLeaseMs, replies, now }`. `replies` is `true` to claim only replies and `false` to claim only sends and publishes. A custom persistence written for an unreleased version needs the new signature.
- `PostgresPersistence` provisions a second index, `outgoing_messages_replies_available_at_idx`, and `outgoing_messages_available_at_idx` no longer covers replies. `MongodbPersistence` provisions an index on `{ kind: 1, availableAt: 1 }` instead of `{ availableAt: 1 }`. No release has these tables, but a database provisioned with an unreleased version needs `bus provision` again before the bus starts. What it stored is kept, and its old indexes can stay. On Postgres, drop `outgoing_messages_available_at_idx` first to have it made again without replies.
- `scheduledMessageRoundTripTests` checks that each kind of message is claimed separately.
