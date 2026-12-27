---
'@node-ts/bus-core': minor
'@node-ts/bus-cli': patch
'@node-ts/bus-nestjs': patch
'@node-ts/bus-messages': patch
---

Generated message types are now optional. A bus whose messages and workflow state only have fields JSON restores, such as strings, numbers, booleans, and objects and arrays of them, no longer needs `withMessageTypes()` or `@node-ts/bus-cli`.

- Without `withMessageTypes()`, `initialize()` no longer throws `MessageTypesMissing`. The compiler rejects the messages and state that need message types instead. In plain JavaScript nothing is checked, so Dates arrive as ISO strings.
- Once `withMessageTypes()` is called, even with no arguments, every handled message and workflow state still needs an entry.
- A bus without message types logs a warning, once for each message or state, when it sends a message it also handles, or saves workflow state, with a value JSON can't restore that the compiler couldn't see, such as a `Date` in a field typed `any`. It names the message's field, but no keys inside it, which can be data. (#376)
