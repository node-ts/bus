---
'@node-ts/bus-core': minor
'@node-ts/bus-test': patch
---

Tell transports how long the bus waits for a stored message to be sent (#368). `TransportSendOptions` has a new optional `timeoutMs`, which the bus sets when it sends a message it has stored: one sent from a handler or `bus.transaction()` with `withOutbox()`, or one sent with `deliverAfter` or `deliverAt`. It sends such a message again if the send fails or takes longer, so a transport that holds messages back, such as while it reconnects, must reject within that time and not send the message afterwards, or it's sent twice. For any other message `timeoutMs` isn't set, and the transport should wait for as long as it takes.

`outboxTests()` in `@node-ts/bus-test` checks that a message stored with a lease isn't claimed until the lease ends.
