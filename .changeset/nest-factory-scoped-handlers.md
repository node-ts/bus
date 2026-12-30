---
'@node-ts/bus-nestjs': minor
---

`@BusHandler()` and `@BusWorkflow()` classes that a request-scoped or transient factory provides, or a factory that injects a request-scoped provider, are now registered, as long as the class is the provider's token. The same goes for a factory of any scope on Nest 11.0. Before, they were skipped without a word, so their messages were discarded if nothing else handled them.

If you have one, these handlers now run when you upgrade:

- Run `bus provision` before you deploy, unless the bus auto-provisions.
- If the bus has message types, add those of their messages.
- Remove any `handlerFor()` function you added to call the class, or each message is handled twice.

The application can fail to start until this is done, or if the bus rejects such a class, its bus isn't registered, or it clashes with the rest of the bus, such as on a bus configured with `asScheduler()`, or a workflow whose state has the same `$name` as another's. The bus logs which classes it newly registered above the error.

A decorated class that still can't be registered, such as one whose factory returns an object that isn't an instance of it, now logs a warning at startup.
