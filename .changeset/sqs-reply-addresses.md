---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': patch
---

Only send replies from the SQS transport to SQS queues (#373). `ctx.reply()` sends to the `replyTo` of the request, which its sender sets, and the transport took any URL in it as a queue. With an `SQSClient` that uses the queue URL as its endpoint, that sent a signed request to any host the sender chose.

- The SQS transport accepts the name of a standard queue, a queue URL on an AWS host in any partition, and one on the endpoint its client sends requests to, such as LocalStack. It takes only the region, account and queue name from the address, and never connects to the address's own host.
- The SQS transport keeps at most 10 clients for replies to queues in other regions, and destroys the one used longest ago when there are more.
- A reply to any other address fails the message being handled with the new `ReturnAddressInvalid`, before the outgoing middleware runs and anything is sent or stored. `defaultRecoverability()` dead-letters it on the first failure.
- `Transport` has a new optional `resolveReturnAddress(address)`, which checks a return address and returns the address to send to. That's the `destination` outgoing middleware sees and the transactional outbox stores.
- A stored reply that fails with `ReturnAddressInvalid` when it's sent is kept and logged as an error, and doesn't pause the sending of other stored messages.
