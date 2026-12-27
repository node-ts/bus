---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs-lambda': minor
'@node-ts/bus-test': minor
---

Keep messages that have no handler, so a rolling deployment doesn't lose a new message that an old instance reads first (#371).

**Breaking:** a message the bus has no handler for is no longer deleted. It fails with a new `HandlerNotRegistered` error, so the recoverability policy retries it, for about 41 minutes by default, then moves it to the dead letter queue. This includes messages without a `$name` that no custom handler matches, replies the requester doesn't handle, and records in a Lambda batch, which now fail. A queue that's still subscribed to messages the service no longer handles will start to fill its dead letter queue: `MIGRATING.md` says how to find and remove those subscriptions before you upgrade. A workflow's `when` handler that matches no instance still deletes the message.

`withUnhandledMessages({ discard })` deletes them instead: `true` for all of them, or a function that picks which, such as by `$name`, which may be missing. Anything else throws `UnhandledMessagesOptionsInvalid`. The bus logs a warning the first time it deletes a message of each name, for up to 1,000 names.

The bus logs one warning for each message name with no handler, instead of an error for each message, and another every 100 attempts at a message that a policy keeps retrying. `InMemoryQueue` still drops messages with no handler, now including replies, which it warns about.

A message named after a property every object has, such as `constructor` or `toString`, is now treated as one with no handler, rather than failing with a `TypeError`.

**Breaking:** `transportTests` in `@node-ts/bus-test` checks that a message with no handler is retried and then dead-lettered.
