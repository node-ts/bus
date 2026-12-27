---
title: Serializers
description: How messages are written as JSON, which fields need generated message types to be restored, and how the compiler finds them.
---

# Serializers

A serializer writes messages to a string when they're sent, and reads them back when they're received. Workflow state goes through it too. This page covers what JSON restores on its own, the generated message types that restore the rest, and writing your own serializer.

## The problem with JSON

Messages are sent as JSON, which has no Dates or classes. Read back naively, a message is plain data:

<<< @/snippets/serializers.ts#problem

## When you need message types

A bus doesn't need message types when its messages and workflow state only hold strings, numbers, booleans, and objects and arrays of them. Write dates as ISO strings and use plain object types, and there's nothing to generate. That also suits services in other languages that read the same messages. A message class still arrives as an instance of its class, with its methods.

To use a `Date`, `Map`, `Set`, `bigint` or class instance in a message, pass the bus [generated message types](#generated-message-types), which say how to restore it.

The compiler tells you which you have. `withHandler()`, `withCustomHandler()` and `withWorkflow()` don't compile for a message or workflow state with a field that JSON can't restore, on a bus without message types. For a message with a `Date` field called `chargedAt`, the error includes:

```txt
"JSON can't restore these fields. Call withMessageTypes() with generated message types first,
or use JSON types such as an ISO string": "chargedAt (Date)"
```

It points at the handler or workflow, and names every field, such as `order.lines[].price (bigint)`. A message that's only sent isn't checked, since restoring it is up to the service that receives it.

## What JSON restores

| Field type                                                                                | Without message types                                                                  |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `string`, `number`, `boolean`, `null`, literals, enums                                    | Restored                                                                               |
| Object types, interfaces, arrays, tuples and `Record<string, T>`                          | Restored, if what they hold is                                                         |
| Optional fields, `T \| undefined`, `T \| null`                                            | As `T`. `undefined` in an array is an error, since it arrives as `null`                |
| Unions                                                                                    | Restored if every member is, so `Date \| string` is an error                           |
| `any`, `unknown`, `object`                                                                | Allowed, and [not checked](#what-the-compiler-can-t-see)                               |
| `Date`, `Map`, `Set`, `bigint`, `symbol`, `Error`                                         | An error                                                                               |
| A nested object with methods, or a class with private fields, such as `Buffer` or `Money` | An error, as `(class instance)`                                                        |
| Methods of the message itself                                                             | Restored, unless it has a `toJSON()` or a private or protected field, which are errors |

A handler whose type no longer says which message it handles is an error too, `its type isn't known here (keep the exact type)`. That happens in an array typed `HandlerFor<Message>[]`, in a variable typed `FunctionWorkflow<OrderState>`, and in a generic function that registers handlers of any message. In a generic function, the error only shows the name of the check, `NeedsMessageTypes<...>`. Let TypeScript infer the type. A helper that registers any message takes a `BusConfigurationWithMessageTypes`, which only a bus with message types matches:

<<< @/snippets/serializers.ts#helper

### What the compiler can't see

These compile, and arrive as plain JSON rather than as their declared type:

- Anything in plain JavaScript, casts, and values that don't match their declared type.
- Fields typed `any` or `unknown` that hold a `Date`, or another type JSON can't restore. A field typed `Iterable<T>` or `ArrayLike<T>` can hold a `Set`, `Map` or typed array the same way.
- A nested class with only public fields, which looks the same as an interface. It arrives as a plain object, so `instanceof` is `false`, and a getter it has is `undefined`. A class that extends `Array` arrives as an array.
- A field of the message class that holds an arrow function, which looks like a method. It's missing on arrival, so declare a method.
- `NaN` and `Infinity`, which JSON writes as `null`.
- A class workflow's `lookup` that reads a `Date` from a message its handler method doesn't take as a parameter.
- Class workflows, or function workflows with different states, held in an array or conditional variable, as in `const workflows = [WorkflowA, WorkflowB]`. If one has all the fields and methods of another, TypeScript can keep only the simpler type, and the other isn't checked. Pass them straight to `withWorkflow()`, or add `as const` to the array.

The bus catches some of these when it runs. The first time it sends a message that it also handles, or saves workflow state, holding a `Date`, `Map`, `Set`, `bigint`, `Buffer` or typed array, it logs a warning that names the message and the field. It can't tell for a message that arrives from another service, and doesn't check when it has message types or a custom serializer.

### Types that never end

The compiler fails with `Type instantiation is excessively deep and possibly infinite` (TS2589) for a generic type that expands forever, such as `interface Nest<T> { next?: Nest<T[]> }`. Call `withMessageTypes()` before registering its handler, which skips the check.

## Generated message types

The default `JsonSerializer` restores Dates, Maps, Sets, bigints and class instances at any depth of a message or workflow state, using the message types generated by `bus generate-message-types` from `@node-ts/bus-cli`. The generator reads your TypeScript source, so messages stay plain classes, with no decorators or `reflect-metadata`.

```sh
npm i -D @node-ts/bus-cli typescript
npx bus generate-message-types --entry 'src/messages/**/*.ts'
```

Pass the generated `messageTypes` to every bus that receives the messages, **before you register its handlers and workflows**:

<<< @/snippets/serializers.ts#message-types

`withMessageTypes()` returns the same configuration with a type that accepts every message, so register on what it returns. When you configure the bus in steps, keep it:

<<< @/snippets/serializers.ts#steps

Once a bus has message types, they have to cover everything it receives, including messages with only JSON fields. `initialize()` throws `MessageTypesMissing`, naming what's missing, unless there's an entry for every message the bus handles and every workflow state it persists. Send-only buses, and messages handled with `withCustomHandler()`, don't need entries.

A bus that handles messages from several message libraries passes the message types of each, as in `withMessageTypes(orderMessageTypes, messageTypes)`. They're merged when the bus is built, and `build()` throws `MessageTypesConflict`, naming both files, if two of them map the same `$name` to different types. `mergeMessageTypes()` from `@node-ts/bus-messages` merges them the same way. Each bus has its own message types, so two buses in one process can use different ones.

Messages stay plain JSON on the wire, so services that don't use the generated file, or aren't written in TypeScript, can still read them. Dates are sent as ISO strings, Maps as objects, Sets as arrays and bigints as strings.

In plain JavaScript, where the generator can't read types, write the entries by hand if you want fields restored: `{ messages: { 'my-app/orders/place-order': 'PlaceOrder' }, types: { PlaceOrder: { fields: { placedAt: 'Date' } } } }`.

The generator's options, the types it supports and its known limits are in [Generating message types](/guide/serializers/message-types).

::: warning Constructors aren't run
Received messages and workflow state are created from their class' prototype, and their fields copied onto it. Constructor logic and field initializers don't run, so a field that's missing from the payload stays `undefined`. `#private` fields aren't sent or restored.
:::

## Custom serializers

A serializer implements `Serializer` from `@node-ts/bus-core`. The bus passes its message types to `deserialize` and `toClass`, so one serializer can be shared by several buses. The compiler can't see what a serializer restores, so a bus with a custom one still calls `withMessageTypes()` before registering messages that JSON can't restore. Register it with `withSerializer()`:

<<< @/snippets/serializers.ts#custom

## See also

- [Generating message types](/guide/serializers/message-types)
- [Class serializer](/guide/serializers/class-serializer), which generated message types replaced in 2.0
- [`Serializer`](/api/bus-core/interfaces/Serializer) and [`generateMessageTypes`](/api/bus-cli/functions/generateMessageTypes) in the API reference
