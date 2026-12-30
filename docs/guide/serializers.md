---
title: Dates and classes in messages
description: How messages are written as JSON, which fields need generated message types to be restored, and how the compiler finds them.
---

# Dates and classes in messages

A serializer writes messages to a string when they're sent, and reads them back when they're received. Workflow state goes through it too. This page covers what JSON restores on its own, the generated message types that restore the rest, and writing your own serializer.

## The problem with JSON

Messages are sent as JSON, which has no Dates or classes. Read back naively, a message is plain data:

<<< @/snippets/serializers.ts#problem

## When you need message types

A bus doesn't need message types when its messages and workflow state only hold strings, numbers, booleans, and objects and arrays of them. Write dates as ISO strings and use plain object types, and there's nothing to generate. That also suits services in other languages that read the same messages. A message class still arrives as an instance of its class, with its methods.

To use a `Date`, `Map`, `Set`, `bigint` or class instance in a message, pass the bus [generated message types](#generated-message-types), which say how to restore it. Or [declare the message with a schema](/guide/messages/schemas) that transforms an ISO string to a `Date`, which needs no message types.

The compiler tells you which you have. `withHandler()`, `withCustomHandler()` and `withWorkflow()` don't compile for a message or workflow state with a field that JSON can't restore, on a bus without message types. For a message with a `Date` field called `chargedAt`, the error includes:

```txt
"JSON can't restore these fields. Call withMessageTypes() with generated message types first,
or use JSON types such as an ISO string": "chargedAt (Date)"
```

It points at the handler or workflow, and names every field, such as `order.lines[].price (bigint)`. A message that's only sent isn't checked, since restoring it is up to the service that receives it.

Generated message types can't restore every field. For a union of objects where only some variants have a `Date`, such as `{ kind: 'card'; chargedAt: Date } | { kind: 'cash' }`, or a tuple with one, use an ISO string instead. [Types it refuses](/guide/serializers/message-types#types-it-refuses) lists each of these and what to use.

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

With a `target` of ES2021 or lower, a nested `{ name: string; message: string; stack?: string }` is also an error, as `Error`.

A handler whose type doesn't say which message it handles is an error too, which starts with `Can't tell which message this handles`. That happens for a plain function, which needs `handlerFor(PlaceOrder, ...)`, in an array typed `HandlerFor<Message>[]`, in a variable typed `FunctionWorkflow<OrderState>`, and in a generic function that registers handlers of any message. In a generic function, the error only shows the name of the check, `NeedsMessageTypes<...>`. Let TypeScript infer the type. A helper that registers any message takes a `BusConfigurationWithMessageTypes`, which only a bus with message types matches:

<<< @/snippets/serializers.ts#helper

A public method of a class workflow that takes an object is checked as if it were a handler, since the class' type doesn't say which methods are. If a helper method is reported because it takes a `Date`, make it `private`.

### What the compiler can't see

These compile, and arrive as plain JSON rather than as their declared type:

- Anything in plain JavaScript, casts, and values that don't match their declared type.
- Fields typed `any` or `unknown` that hold a `Date`, or another type JSON can't restore. A field typed `Iterable<T>` or `ArrayLike<T>` can hold a `Set`, `Map` or typed array the same way.
- A nested class with only public fields, which looks the same as an interface. It arrives as a plain object, so `instanceof` is `false`, and a getter it has is `undefined`. A class that extends `Array` arrives as an array.
- A field of the message class that holds an arrow function, which looks like a method. It's missing on arrival, so declare a method.
- `NaN` and `Infinity`, which JSON writes as `null`.
- A class workflow's `lookup` that reads a `Date` from a message its handler method doesn't take as a parameter.
- Some handlers and workflows held in an array or conditional variable, as in `const workflows = [WorkflowA, WorkflowB]`. When one type has everything another has, TypeScript can keep only the simpler one, and the other isn't checked. A `readonly` [name](/guide/messages#declaring-messages) in each message and workflow state keeps them apart. What's left is a class workflow with the same state as another and all of its methods, so pass those straight to `withWorkflow()`, or add `as const` to the array. Without `static readonly NAME` and `readonly $name`, it also happens to class handlers, to workflows with different states, and to function handlers of messages with the same field names, or of any message if `strictFunctionTypes` is off.
- A function workflow in a variable that's assigned another with more messages, as in `if (paid) workflow = workflow.when(OrderPaid, ...)`. TypeScript rejects it, unless the messages' names aren't `readonly` and one has every field of another.

The bus catches some of these when it runs. The first time it sends a message that it also handles, or saves workflow state, holding a `Date`, `Map`, `Set`, `bigint`, `Error`, `Buffer` or typed array, it logs a warning that names the message and the field. For a value further inside, it names the field of the message that holds it, and never the keys inside that field, which can be data. It can't tell for a message that arrives from another service, and doesn't check when it has message types or a custom serializer.

### Types that never end

The compiler fails with `Type instantiation is excessively deep and possibly infinite` (TS2589) for a generic type that expands forever, such as `interface Nest<T> { next?: Nest<T[]> }`. Call `withMessageTypes()` before registering its handler, which skips the check.

## Generated message types

The default `JsonSerializer` restores Dates, Maps, Sets, bigints and class instances at any depth of a message or workflow state, using the message types generated by `bus generate-message-types` from `@node-ts/bus-cli`. The generator reads your TypeScript source, so messages stay plain classes, with no decorators or `reflect-metadata`.

```sh
npm i -D @node-ts/bus-cli
npx bus generate-message-types --entry 'src/messages/**/*.ts'
```

Pass the generated `messageTypes` to every bus that receives the messages, **before you register its handlers and workflows**:

<<< @/snippets/message-types.ts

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
- [Upgrading to 2.0](/upgrading/v2#node-ts-bus-class-serializer), if you used `@node-ts/bus-class-serializer`
- [`Serializer`](/api/bus-core/interfaces/Serializer) and [`generateMessageTypes`](/api/bus-cli/functions/generateMessageTypes) in the API reference
