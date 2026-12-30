---
'@node-ts/bus-postgres': patch
---

Retry a message whose handler commits the outbox's Postgres transaction early and then fails (#380). Its inbox record was kept, so the retry was skipped as already handled, and the message was lost. What the failed attempt wrote is kept too, so the retry writes it again.
