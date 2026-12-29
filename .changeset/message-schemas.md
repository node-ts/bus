---
'@node-ts/bus-messages': minor
'@node-ts/bus-core': minor
'@node-ts/bus-cli': minor
---

Declare a message with a [Standard Schema](https://standardschema.dev), such as one from Zod, Valibot or ArkType: `defineCommand('my-app/place-order')(schema)`. The message is checked when it's created, which throws `MessageSchemaMismatch`, and when it's received, where one that doesn't match is dead-lettered at once with `ReceivedMessageSchemaMismatch`. Handlers get the schema's output, such as a `Date` from an ISO string, without generated message types. Create a message as a handler gets it in tests with `receivedMessage()`.

Update `@node-ts/bus-messages` and `@node-ts/bus-core` together: an older `@node-ts/bus-core` doesn't apply the schema.
