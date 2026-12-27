---
'@node-ts/bus-core': minor
'@node-ts/bus-messages': patch
'@node-ts/bus-test': minor
---

**Breaking:** without message types, `withHandler()`, `withCustomHandler()` and `withWorkflow()` no longer compile for a message or workflow state with a field JSON can't restore, such as a `Date`, `Map`, `Set`, `bigint` or class instance with methods. The error names each field and the fix.

- Call `withMessageTypes()` first, and register handlers and workflows on what it returns, a `BusConfigurationWithMessageTypes`, which accepts any message. `withHandler(handler).withMessageTypes(messageTypes)` no longer compiles for such a message.
- A plain function, or a handler whose type was widened, is reported with an error of its own, which names `handlerFor()`.
- `Message` has a field that only exists in the types. It stops TypeScript dropping a message that has every field of another from a list of handlers, which would hide its `Date`. Declare names as `static readonly NAME` with `readonly $name = X.NAME` to keep messages apart whatever their fields, as the docs now do.
- Handlers of different messages, class handlers and function handlers can now be passed in one `withHandler()` call.
- `FunctionWorkflow` has a second type parameter with the messages the workflow handles. A library that exports workflows and emits declaration files must export those messages too.
- In bus-test, `RoundTripReceiver.withHandlers()` takes a configuration that was given message types.

See `MIGRATING.md` for the few other registrations that need a change. (#376)
