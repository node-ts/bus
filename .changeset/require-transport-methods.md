---
'@node-ts/bus-core': minor
---

**Breaking:** a custom transport must implement `sendToAddress()` and `assertSendable()`, which were optional (#535). Without them, a reply failed once a request arrived, and a message that the broker always refuses could be retried for ever. `build()` now throws `TransportMethodsMissing`, which names what's missing. Every released 2.x transport of `@node-ts` has both, so those keep working. `TransportReplyNotSupported` is removed, as nothing throws it any more.

See [Changes since 2.0](https://node-ts.github.io/bus/upgrading/v2#custom-transports-need-two-more-methods).
