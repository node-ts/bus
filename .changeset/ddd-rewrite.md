---
'@node-ts/ddd': major
---

**Breaking:** `@node-ts/ddd` is rewritten, and has a [guide](https://node-ts.github.io/bus/ddd) to domain-driven design in TypeScript (#521).

- `defineRepository()` loads an aggregate, changes it, saves it if nobody else did since, and publishes its events, in one transaction. Changes made at once no longer overwrite each other, and an event is no longer lost when the broker is down.
- It works with any ORM or database: you write three queries, and `storeChecks()` tests them on your own database.
- It needs the `@node-ts/bus-core` that has `failTransaction()`. In `bus.transaction()` of an older one, it refuses to save.
- It has no dependencies. TypeORM, inversify and `reflect-metadata` are no longer needed, and `@node-ts/ddd-types` isn't used any more.
- `AggregateRoot`, `WriteRepository`, `ReadRepository`, `WriteModel`, `Entity`, `ValueObject` and `DomainError` are gone. [Upgrading from 0.2](https://node-ts.github.io/bus/ddd/upgrading) says what replaces each.
