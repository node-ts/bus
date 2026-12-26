---
'@node-ts/bus-core': minor
---

**Breaking:** handlers, concurrency values and messages that used to be silently ignored now throw an error that names them and the fix (#375):

- `withHandler()` and `withCustomHandler()` throw the new `HandlerNotRecognized` for anything that's neither a function handler nor a named class with a `handle` method, without constructing it. A class whose `handle` is a property holding an arrow function was skipped, or failed every message when it was declared with `handlerFor`. Handlers registered through `@node-ts/bus-nestjs` are checked the same way.
- `withConcurrency()` throws the new `ConcurrencyInvalid` for anything but a positive integer. `NaN`, such as from `Number(process.env.UNSET)`, started a bus that never read a message.
- `send()`, `publish()` and `ctx.reply()` throw the new `MessageNameMismatch` for a message whose class has a static `NAME` that isn't its `$name`, since handlers are subscribed to `NAME` and would never receive it. The contexts from `handlerContext()` and `workflowContext()` do too. `defaultRecoverability()` dead-letters a message whose handler sends one on its first failure, so it's kept.

See `MIGRATING.md`.
