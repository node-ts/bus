---
'@node-ts/bus-core': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-mongodb': minor
'@node-ts/bus-test': minor
---

Replies that are stored to send later, by the transactional outbox, are sent separately from other stored messages (#402), so replies that can't be delivered, such as to a queue that doesn't exist or can't be reached, never pause or hold up messages sent with `deliverAfter` or `deliverAt`, or by the outbox. A stored reply that fails to send is kept and tried again each time its lease ends, up to 5 minutes apart, and doesn't pause other replies. Failures are logged as one warning a minute at most, with how many there were, or as one error a minute for replies to addresses the transport doesn't send to. After a transaction is committed, replies are sent once the other messages are sent and deleted from the store, so one that fails or hangs doesn't hold them back, or have them sent again if the process stops.

A stored message of any kind that's sent after its 10 second timeout is deleted, rather than sent again each time its lease ends.

- `Persistence.claimDueOutgoingMessages` takes `ClaimOutgoingMessagesOptions`, `{ limit, leaseMs, maxLeaseMs, replies, now }`. `replies` is `true` to claim only replies and `false` to claim only sends and publishes.
- `PostgresPersistence` and `MongodbPersistence` provision an index for claiming each kind.
- `scheduledMessageRoundTripTests` checks that each kind of message is claimed separately.
