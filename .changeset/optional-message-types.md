---
'@node-ts/bus-core': minor
'@node-ts/bus-cli': patch
'@node-ts/bus-nestjs': patch
'@node-ts/bus-messages': patch
---

A bus only needs generated message types, from `withMessageTypes()` and `@node-ts/bus-cli`, if its messages or workflow state have fields JSON can't restore. Strings, numbers, booleans, and objects and arrays of them don't need any (#376).

- Without `withMessageTypes()`, the compiler rejects the messages and state that need message types. In plain JavaScript nothing is checked, so Dates arrive as ISO strings.
- Once `withMessageTypes()` is called, even with no arguments, every handled message and workflow state needs an entry, or `initialize()` throws `MessageTypesMissing`.
- A bus without message types logs a warning, once for each message or state, when it sends a message it also handles, or saves workflow state, with a value JSON can't restore that the compiler couldn't see, such as a `Date` in a field typed `any`. It names the message's field, but no keys inside it, which can be data.
