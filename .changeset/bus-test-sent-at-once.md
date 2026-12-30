---
'@node-ts/bus-test': minor
---

`transportTests` checks that 50 messages sent at once each arrive once, and that when one of 10 messages handled together fails, only that one is delivered again (#384). Its bus now has a concurrency of 10.
