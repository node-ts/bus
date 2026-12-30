---
'@node-ts/bus-nestjs': patch
---

Register `@BusHandler()` and `@BusWorkflow()` classes that a request-scoped or transient factory provides under the class as its token. The same goes for a factory of any scope on Nest 11.0. They were skipped without a word, so their messages were discarded if nothing else handled them. Since the bus now handles their messages, run `bus provision` when you upgrade if you have one, unless the bus auto-provisions.

A decorated class that still can't be registered, such as one whose factory returns an object that isn't an instance of it, now logs a warning at startup.
