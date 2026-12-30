---
'@node-ts/bus-opentelemetry': minor
---

Messages no longer become part of a span that's active when `bus.start()` is called, such as a startup span (#508). It used to be the parent of each message that carries no trace context, and of every stored and recurring message sent, for as long as the bus ran. They now start traces of their own. This needs the bus-core of this release. `bus.receive()` still uses the active span.
