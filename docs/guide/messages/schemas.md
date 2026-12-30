---
title: Message schemas
description: Declare a message with a Zod, Valibot or ArkType schema, so it's checked when it's created and when it's received.
---

# Message schemas

A message can be declared with a schema from a validation library, instead of with a class or a type. The bus then checks the message when it's created and again when it's received, so a handler never gets one that doesn't match, and gets values the schema has transformed, such as a `Date`, without generated message types. This page covers declaring one, what's checked when, and changing a schema that's in use.

It works with any library that implements [Standard Schema](https://standardschema.dev), such as Zod, Valibot and ArkType. The bus doesn't depend on any of them. Update `@node-ts/bus-messages` and `@node-ts/bus-core` together: an older `@node-ts/bus-core` doesn't apply the schema.

## Declaring a message with a schema

Pass the schema to `defineCommand` or `defineEvent`, where the type of the fields [goes otherwise](/guide/messages#without-a-class):

::: code-group

<<< @/snippets/message-schemas.ts#zod [Zod]

<<< @/snippets/message-schemas.ts#valibot [Valibot]

:::

The schema describes an object with the message's own fields. Leave out `$name` and `$version`, which the bus adds itself and never shows to the schema. Its input has to be something JSON can carry, so take an ISO string and transform it to a `Date`, rather than taking a `Date`. A schema that breaks either rule doesn't compile.

::: warning Schemas must be synchronous
A message whose schema returns a promise is always refused, but Valibot and ArkType can accept one with an async transform, and leave its promise in the message. Either way, an async check or transform that rejects can end the process, which a sender could cause by choosing the values. Do async checks in the handler instead, where a failure is retried.
:::

## Input and output

A schema that transforms has two types: the input it takes, and the output it returns. The message is created and sent as the **input**:

<<< @/snippets/message-schemas.ts#send

Handlers and workflows get the **output**, which is also what `MessageOf` gives:

<<< @/snippets/message-schemas.ts#handle

The schema is applied once each time the message is delivered, and every handler of the message gets the same output. A transform doesn't have to accept what it returns. Delayed messages, and messages in the [outbox](/guide/outbox), are stored as the input.

So a handler can't send the message it got: its receiver would apply the schema to the output. Sending, publishing or replying with it throws `ReceivedMessageNotSendable`. Create a new message with `PlaceOrder(...)`, or to handle the same one again later, call [`returnMessage()`](/guide/recoverability#failing-and-returning-messages). The bus doesn't recognise a copy of it, such as `{ ...message }`.

Return a new value from a transform rather than changing the one it's given, such as with `push()`. That one can be the sender's own data, or be read again when the message is retried.

[Middleware](/guide/middleware) for the `incoming` and `outgoing` stages sees the input, and so does a [recoverability policy](/guide/recoverability#custom-policies). Handler middleware sees the output.

Workflow state isn't part of the message. If it holds a `Date`, it still needs [message types](/guide/serializers#when-you-need-message-types).

## When a message doesn't match

**When it's created**, `PlaceOrder(...)` throws `MessageSchemaMismatch`, before anything is sent. In a handler, that's a failure like any other, and is retried by the [recoverability policy](/guide/recoverability). A message built without its definition, or changed by middleware, is only checked by its receiver.

**When it's received**, it goes to the dead letter queue at once with a `ReceivedMessageSchemaMismatch`, and no handler is called. The recoverability policy isn't asked, since a retry would fail the same way. The schema is applied before the [inbox](/guide/outbox#the-inbox) is checked, so a second copy of a message that was already handled is dead-lettered too, if the schema no longer accepts it.

Both errors only have the number of issues, such as `my-app/orders/place-order doesn't match its schema: 2 issues`. Errors are logged, and an issue can quote the message's values, or name a key that its sender chose. To see the issues, run the schema on the body of the dead letter, without `$name` and `$version`:

<<< @/snippets/message-schemas.ts#issues

## Changing a schema

The rules for [changing any message](/guide/messages/changing-a-message) apply, and matter more with a schema: an old instance that runs beside a new one doesn't misread a message that its schema doesn't accept, but dead-letters it. So deploy in this order:

- **Adding an optional field, or one with a default**, is safe in any order, unless the schema is strict. Don't make message schemas strict, such as with `z.strictObject()`: they reject fields they don't know.
- **Accepting more**, such as a new enum value: deploy the receivers first, then the senders.
- **Accepting less, or adding a required field**: deploy the senders first. Deploy the receivers once the older messages have been handled, including [delayed](/guide/delayed-delivery) ones.
- **Anything else** is a [new message](/guide/messages/changing-a-message#replacing-a-message), with a new name.

Dead letters are kept as they arrived, so a message that was rejected too early can be [replayed](/guide/dead-letters) once its receiver is deployed.

Moving a message from generated message types to a schema doesn't change what's sent, if the schema takes what JSON holds now, such as an ISO string for a `Date`. Remove `withMessageTypes()` only once no other message or workflow state needs it.

## Using it with the rest of the bus

- **Message types**: a message with a schema doesn't need them. `bus generate-message-types` still writes an entry with its name, which the bus uses to [provision](/guide/provisioning#what-gets-provisioned) its topic, and ignores otherwise. When you move a message to a schema, generate them again in the services that send it too: one that doesn't handle the message can't tell that it has a schema, and would restore the fields of an old entry in a delayed message before sending it.
- **Custom handlers**: `withCustomHandler()` isn't given the definition, so it can't apply the schema. Use `withHandler()`.
- **Adding properties to a definition**: with TypeScript 7, pass the message's type for a definition like `Object.assign(defineCommand(name)(schema), { topic })`, or it doesn't compile: `handlerFor<PlaceOrder>(PlaceOrder, ...)`, and `startedBy(PlaceOrder as MessageDeclaration<PlaceOrder>, ...)` in a workflow.
- **Declaring a message twice**: registering handlers for one name with different schemas, or with and without one, throws `MessageSchemaConflict`.
- **Your own `schema` property**: a `schema` on a message class, or added to a definition without one, is ignored. Only a schema passed to `defineCommand` or `defineEvent` is applied.

## Testing a handler

`PlaceOrder(...)` creates the message as it's sent. To call a handler with the message as it's received, create it with `receivedMessage()`, which applies the schema:

<<< @/snippets/message-schemas.ts#test

[`testWorkflow()`](/guide/testing#running-a-workflow) applies the schema itself, so pass `when()` the message as it's sent.

## See also

- [Messages and handlers](/guide/messages), for the other ways to declare a message
- [Dates and classes in messages](/guide/serializers), for restoring Dates without a schema
- [Retries and dead letters](/guide/recoverability), for dead letters and replaying them
- [`defineCommand`](/api/bus-messages/functions/defineCommand) and [`receivedMessage`](/api/bus-core/functions/receivedMessage) in the API reference
