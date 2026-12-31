---
title: Testing
titleTemplate: 'Testing DDD aggregates and repositories in TypeScript | @node-ts/ddd'
description: Test DDD aggregates without a database, the code around them with an in-memory store, repositories on your real database, and message handlers and workflows on the bus.
---

# Testing

Most tests are of the aggregate, since that's where the rules are. The rest needs few. The examples use the test runner of Node.js, and work the same with others.

## An aggregate

Call its methods, and look at its events and its state. There's nothing to set up or fake:

<<< @/snippets/ddd/order-testing.ts#aggregate

## Code that saves

`inMemoryStore()` stands in for the database:

<<< @/snippets/ddd/order-testing.ts#saving

It notices two changes at once, as a database does, but it can't roll back: what was saved stays, even if something fails after that.

## A store

Only your real database shows that the queries work, and don't let two changes at once overwrite each other. [`storeChecks()`](/ddd/stores#check-it) has the tests.

## On the bus

In a test of a handler, [`handlerContext()`](/guide/testing#testing-a-handler) records what's published:

<<< @/snippets/ddd/order-testing.ts#handler

[`testWorkflow()`](/guide/testing#running-a-workflow) runs a [workflow](/ddd/workflows), with a clock that the test moves:

<<< @/snippets/ddd/order-testing.ts#workflow

## See also

- [Testing](/guide/testing), for everything on the bus
