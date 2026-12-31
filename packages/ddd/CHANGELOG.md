# @node-ts/ddd

## 1.0.0

### Major Changes

- e3b7f78: **Breaking:** `@node-ts/ddd` is rewritten, works without the bus, and has a [guide](https://node-ts.github.io/bus/ddd) to domain-driven design in TypeScript (#521, #527).

  - `defineRepository()` loads an aggregate, changes it, and saves it if nobody else did since, in a transaction of your own ORM or driver. Changes made at once no longer overwrite each other, and a change that does nothing writes nothing. It returns the events that the aggregate recorded.
  - With `publish`, it saves in the transaction of `@node-ts/bus` instead, and publishes the events in that, so an event is no longer lost when the broker is down.
  - `record()` says what happened, and takes only the fields that change. `DomainEvent()` declares an event in one line.
  - It works with any ORM or database: you write three queries, and `storeChecks()` tests them on your own database.
  - It has no dependencies. TypeORM, inversify, `reflect-metadata` and the bus are no longer needed, and `@node-ts/ddd-types` isn't used any more. To publish, it needs the `@node-ts/bus-core` that has `failTransaction()`.
  - `AggregateRoot`, `WriteRepository`, `ReadRepository`, `WriteModel`, `Entity`, `ValueObject` and `DomainError` are gone. [Upgrading from 0.2](https://node-ts.github.io/bus/ddd/upgrading) says what replaces each.
