---
title: Plain functions instead of classes
titleTemplate: 'Functional domain modelling (DDD) in TypeScript | @node-ts/ddd'
description: Functional DDD in TypeScript. Write an aggregate as plain functions that return the new state and the domain events, with no class or base class.
---

# Plain functions instead of classes

An aggregate doesn't have to be a class. This page writes the same order as plain data, with functions that change it. Everything else in the guide works the same, so choose what you like better, and use one style in a service.

## The order

Each function takes the state and returns the new state with what happened. Here the events are plain objects too:

<<< @/snippets/ddd/order-functions.ts#domain

`AggregateChange` is only a type, so nothing is left of the import once it's compiled.

## The repository

Leave out `aggregate`, and name the types of the state and the events:

<<< @/snippets/ddd/order-functions.ts#repository

## Using it

`change()` takes a function that returns what yours do, and `add()` takes the result of one:

<<< @/snippets/ddd/order-functions-usage.ts#handler

<<< @/snippets/ddd/order-functions-usage.ts#add

## Testing it

<<< @/snippets/ddd/order-functions-usage.ts#test

## See also

- [Aggregates and domain events](/ddd/aggregates), the same order as a class
- [`FunctionRepository`](/api/ddd/interfaces/FunctionRepository) in the API reference
