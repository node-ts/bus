---
'@node-ts/bus-azure-service-bus': patch
'@node-ts/bus-core': patch
'@node-ts/bus-postgres': patch
'@node-ts/bus-rabbitmq': patch
'@node-ts/bus-sqs': patch
---

A message that fails is now always retried or dead-lettered, whatever it or its error contains (#414). On every transport, some values made the bus throw while it settled the message, so the recoverability policy was never asked or its decision never carried out, and the message was handled again and again without reaching the dead letter queue:

- An error with data nested thousands of levels deep, or a getter or `toJSON` that throws. It's now logged with the nesting cut off at 100 levels, or with only its name, message and stack.
- An error whose `name`, `message` or `stack` isn't a string, or a thrown value that can't be turned into text, such as `Object.create(null)`. The `bus-failure` metadata now always holds text, and `error.name` is truncated to 200 characters.
- A `messageId` that isn't a string, which only a sender outside the bus can set. It's left out of `bus-failure`, and the message's attributes still have it.
- A logger that throws on what it's given, such as one that writes JSON. The bus now logs the message again with the error in `loggingError` instead of its context, and carries on.

`serializeError` is exported from `@node-ts/bus-core`, for transports and persistence adapters to log errors with. The transports use it, so update them together with `@node-ts/bus-core`.
