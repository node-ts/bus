---
title: Upgrading from 0.2
titleTemplate: 'Upgrading @node-ts/ddd from 0.2 to 1.0'
description: Upgrade @node-ts/ddd from 0.2 to 1.0. What replaces AggregateRoot, WriteRepository, ReadRepository, Entity and ValueObject, and how to move your data.
---

# Upgrading from 0.2

1.0 is a rewrite. The ideas are the same, but nothing you import is, so plan to move a service in one go.

0.2 published an aggregate's events after it was saved, so they were lost if the broker was down. And if two people changed one aggregate at once, the second overwrote the first without an error. Both are fixed.

## Before you start

- It needs Node.js 24 and [version 2 of the bus](/upgrading/v2), with a [Postgres](/persistence/postgres) or [MongoDB](/persistence/mongodb) persistence and `withOutbox()`.
- Remove `@node-ts/ddd-types`. Remove `typeorm`, `inversify`, `@node-ts/logger-core` and `reflect-metadata` too, unless your own code uses them.

## What replaces what

| In 0.2                                          | In 1.0                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `AggregateRoot`                                 | [`Aggregate`](/ddd/aggregates), or [plain functions](/ddd/functions)                                 |
| `when()` and the `whenX()` methods              | `record(event, newState)`, in the method that decides                                                |
| `async` methods that call other services        | Call them first, and pass in what they return                                                        |
| Recording a bus `Event`                         | A class of your own, which `publish` [turns into a message](/ddd/integration-events)                 |
| `changes`                                       | `events`                                                                                             |
| `clearChanges()`                                | In a test, start from `new Order(state)`, which has no events                                        |
| `version`, `fetchVersion`                       | Kept by the repository, outside the aggregate                                                        |
| `delete()`, `isDeleted`, `DeletingNewAggregate` | A status such as `'deleted'`, with an event. Remove the row with a query of your own if it has to go |
| `WriteRepository`                               | [`defineRepository()`](/ddd/repositories) with [a store](/ddd/stores)                                |
| `getById()` and `save()`                        | `change()`, which does both, and `add()` for a new one                                               |
| `toAggregateRoot()`                             | The store's `load()`                                                                                 |
| `WriteModel`, `AggregateRootModel`, `Model`     | Your own table or entity, such as the one for [TypeORM](/ddd/stores#postgres)                        |
| `ReadRepository`, `EntityNotFound`              | A query                                                                                              |
| `Entity`                                        | An interface with an `id`, inside the state                                                          |
| `ValueObject`                                   | [A function that checks a value](/ddd/aggregates#checking-single-values)                             |
| `DomainError`                                   | Errors of your own that extend `Error`                                                               |
| `PersistenceError`                              | Nothing. Each [error](/ddd/repositories#what-it-refuses) extends `Error`                             |
| `AggregateNotFound`, `AggregateAlreadyExists`   | The same names. `id` is now `aggregateId`, and the text no longer has it                             |
| `Uuid`, from `@node-ts/ddd-types`               | `string`                                                                                             |

## Your data

You can keep your tables. The store reads the `version` column that 0.2 wrote, and counts on from there. It only has to be a number, and not null.

Stop the services on 0.2 before those on 1.0 start to write. 0.2 doesn't check the version, so it could overwrite what 1.0 saved.

## See also

- [Domain-driven design](/ddd), where the new guide starts
- [Saving an aggregate with its events](/ddd/repositories)
