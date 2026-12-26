---
'@node-ts/bus-test': patch
---

`transportTests` checks that a transport returns a new `TransportMessage` for each delivery, including each retry (#353). A custom transport that hands out the same object again fails the suite.
