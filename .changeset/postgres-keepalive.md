---
'@node-ts/bus-postgres': patch
---

`PostgresTransport` and `PostgresPersistence` recover by themselves after a failover (#499). When the database's server froze or dropped off the network without closing its connections, and a replacement took its address, a waiting query could hang until the service was restarted. TCP keepalive is now on for every connection they make, with a delay of 10 seconds. `keepAlive` and `keepAliveInitialDelayMillis` in `connection` still win, now for the connection that listens for messages too.

A pool that you pass in needs those settings itself. [The docs](https://node-ts.github.io/bus/persistence/postgres#when-the-database-stops-answering) say how, and what keepalive doesn't cover.
