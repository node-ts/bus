---
'@node-ts/bus-core': patch
---

Delayed messages leave on time again once the persistence is back after an outage (#499). Sending them stayed paused until one had been sent, so the first one due after the outage could leave up to a minute late. It now resumes with the first claim that works, even if nothing is due.
