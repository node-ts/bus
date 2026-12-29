---
title: Message schemas
description: Declare a message with a Zod, Valibot or ArkType schema, so it's checked when it's created and when it's received.
---

# Message schemas

A message can be declared with a schema from a validation library, instead of with a class or a type. The bus then checks the message when it's created and again when it's received, so a handler never gets one that doesn't match, and gets values the schema has transformed, such as a `Date`, without generated message types. This page covers declaring one, what's checked when, and changing a schema that's in use.

It works with any library that implements [Standard Schema](https://standardschema.dev), such as Zod, Valibot and ArkType. The bus doesn't depend on any of them.

## Declaring a message with a schema

Pass the schema to `defineCommand` or `defineEvent`, where the type of the fields [goes otherwise](/guide/messages#without-a-class):

::: code-group

<<< @/snippets/message-schemas.ts#zod [Zod]

<<< @/snippets/message-schemas.ts#valibot [Valibot]

:::

The schema describes an object with the message's own fields. Leave out `$name` and `$version`, which the bus adds itself and never shows to the schema. Its input has to be something JSON can carry, so take an ISO string and transform it to a `Date`, rather than taking a `Date`. A schema that breaks either rule doesn't compile.

## Input and output

A schema that transforms has two types: the input it takes, and the output it returns. The message is created and sent as the **input**:

<<< @/snippets/message-schemas.ts#send

Handlers and workflows get the **output**, which is also what `MessageOf` gives:

<<< @/snippets/message-schemas.ts#handle

The schema is applied once each time the message is delivered, and every handler of the message gets the same output. It's never applied to its own output, so a transform doesn't have to accept what it returns. Delayed messages, and messages in the [outbox](/guide/outbox), are stored as the input.

[Middleware](/guide/middleware) for the `incoming` and `outgoing` stages sees the input, and so does a [recoverability policy](/guide/recoverability#custom-policies). Handler middleware sees the output.

Workflow state isn't part of the message. If it holds a `Date`, it still needs [message types](/guide/serializers#when-you-need-message-types).

## When a message doesn't match

**When it's created**, `PlaceOrder(...)` throws `MessageSchemaMismatch`, before anything is sent. In a handler, that's a failure like any other, and is retried by the [recoverability policy](/guide/recoverability). A message built without its definition, or changed by middleware, is only checked by its receiver.

**When it's received**, it goes to the dead letter queue at once with a `ReceivedMessageSchemaMismatch`, and no handler is called. The recoverability policy isn't asked, since a retry would fail the same way.

Both errors have the number of issues and the names of the fields they're in, such as `my-app/orders/place-order doesn't match its schema: 2 issues, in orderId and placedAt`. They leave out the issues themselves, since libraries quote the message's values in them, and errors are logged. To see them, run the schema on the body of the dead letter, without `$name` and `$version`:

<<< @/snippets/message-schemas.ts#issues

::: warning Schemas must be synchronous
A schema that returns a promise doesn't match, whatever it resolves to. Look things up in the handler instead, where a failure is retried.
:::

## Changing a schema

While a new version is being deployed, old and new instances run side by side, and an old one dead-letters a message its schema doesn't accept. So the order matters:

- **Adding an optional field, or one with a default**, is safe in any order, unless the schema is strict. Don't make message schemas strict, such as with `z.strictObject()`: they reject fields they don't know.
- **Accepting more**, such as a new enum value: deploy the receivers first, then the senders.
- **Accepting less, or adding a required field**: deploy the senders first. Deploy the receivers once the older messages have been handled, including [delayed](/guide/delayed-delivery) ones.
- **Anything else** is a new message, with a new name.

Dead letters are kept as they arrived, so a message that was rejected too early can be [replayed](/guide/recoverability#replaying-dead-lettered-messages) once its receiver is deployed.

Moving a message from generated message types to a schema doesn't change what's sent, if the schema takes what JSON holds now, such as an ISO string for a `Date`. Remove `withMessageTypes()` only once no other message or workflow state needs it.

## Using it with the rest of the bus

- **Message types**: a message with a schema doesn't need them. `bus generate-message-types` still writes an entry with its name, which the bus uses to [provision](/guide/provisioning#what-gets-provisioned) its topic, and ignores otherwise.
- **Custom handlers**: `withCustomHandler()` isn't given the definition, so it can't apply the schema. Use `withHandler()`.
- **Declaring a message twice**: registering handlers for one name with different schemas, or with and without one, throws `MessageSchemaConflict`.
- **Your own `schema` property**: a `schema` on a message class, or added to a definition without one, is ignored. Only a schema passed to `defineCommand` or `defineEvent` is applied.

## Testing a handler

`PlaceOrder(...)` creates the message as it's sent. To call a handler with the message as it's received, create it with `receivedMessage()`, which applies the schema:

<<< @/snippets/message-schemas.ts#test

[`testWorkflow()`](/guide/testing#running-a-workflow) applies the schema itself, so pass `when()` the message as it's sent.

## See also

- [Messages](/guide/messages), for the other ways to declare a message
- [Serializers](/guide/serializers), for restoring Dates without a schema
- [Recoverability](/guide/recoverability), for dead letters and replaying them
- [`defineCommand`](/api/bus-messages/functions/defineCommand) and [`receivedMessage`](/api/bus-core/functions/receivedMessage) in the API reference
