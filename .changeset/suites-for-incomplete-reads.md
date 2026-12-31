---
'@node-ts/bus-test': minor
---

`deadLetterTests` takes `isAlwaysIncomplete`, for a transport whose broker never says for certain that a queue is empty. `transportConnectionTests` takes `leavesFrozenConnections`, for a client that leaves a connection to a broker that stopped answering to the operating system. `transportTests` accepts `ReturnAddressInvalid` for a reply to an address that can't be a queue.
