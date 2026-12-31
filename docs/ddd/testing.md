---
title: Testing
titleTemplate: 'Testing DDD aggregates and repositories in TypeScript | @node-ts/ddd'
description: Test DDD aggregates without a database, message handlers with an in-memory store, repositories on your real database, and workflows with a clock you control.
---

# Testing

Most tests are of the aggregate, since that's where the rules are. The rest needs few. The examples use the test runner of Node.js, and work the same with others.

## An aggregate

Call its methods, and look at its events and its state. There's nothing to set up or fake:

<<< @/snippets/ddd/order-testing.ts#aggregate

## A handler

`inMemoryStore()` stands in for the database, and [`handlerContext()`](/guide/testing#testing-a-handler) records what's published:

<<< @/snippets/ddd/order-testing.ts#handler

The in-memory store can't roll back: what was saved stays, even if the handler fails after that.

## A store

Only your real database shows that the queries work, and don't let two changes at once overwrite each other. [`storeChecks()`](/ddd/stores#check-it) has the tests.

## A workflow

[`testWorkflow()`](/guide/testing#running-a-workflow) runs it, with a clock that the test moves:

<<< @/snippets/ddd/order-testing.ts#workflow

## See also

- [Testing](/guide/testing), for everything else on the bus
