# ddd

Saves aggregates in a transaction of the application's own or, with `publish`, in the bus' transaction with their events. Read the root `CLAUDE.md` first. Consumer docs: `docs/ddd.md` and `docs/ddd/`.

## Design

- **It works without the bus, and the bus doesn't know this package.** It has no dependencies: `BusContext` and `IntegrationEvent` describe what it uses of the bus, and `src/test` and `docs/test` check that they fit the real one. `tools/check-packages.mjs` installs, type checks and runs it alone (`tools/types/ddd-alone.mts`). The README, the guide and the tutorial start without the bus, and mark the pages that need it.
- **What `add()` and `change()` are given goes to the store as it is.** Without `publish`, that's what the driver runs a transaction on: an object, or a function in Knex. Its type is the store's `TTransaction`. With `publish`, it's a `BusContext`, and `busStore()` turns a store on a driver's transaction into one on that, so nobody writes a store twice.
- **The two can't be mixed up.** A store on a `BusContext` needs `publish`, and one on another transaction can't have it (`PublishOption`). `inMemoryStore()` takes anything, so it's also checked at runtime: without `publish`, anything with a `publish()` method is refused with `PublishMissing`.
- **A pool isn't a transaction.** The repository refuses one of `pg`, also as Drizzle's `$client`, with `TransactionMissing`. For the rest, the guide's stores refuse the driver itself, by type or by asking it whether a transaction is open. Only refuse what's certain: a Drizzle or Prisma client on the bus' own connection is a valid transaction.
- Nothing notices `postgresTransaction(ctx)` in a repository without `publish`, since it's an ordinary client. The guide warns of it.
- `add()` and `change()` return the state and all events, published or not.
- **A change without an event that leaves the state as it was writes nothing**, so that repeated requests don't conflict. `contentsOf()` lists the state before the change, since it can be changed in place, and gives up on anything but plain data: when in doubt, it's written.
- It isn't in the `linked` group of `.changeset/config.json`, so it has versions of its own.
- **No change or event may be lost without an error.** `defineRepository()` checks and translates the events before it saves, and closes the aggregate, so that an event recorded later throws `AggregateAlreadySaved`. Without the bus, rolling back is up to the caller, which the guide says. On the bus, a change that can't be kept calls the public `ctx.returnMessage()` before it throws, or in `bus.transaction()` `ctx.failTransaction()`, so nothing is committed even if the caller catches the error. They aren't called for `AggregateAlreadyExists`, `AggregateNotFound` or an error of the aggregate's own, which a caller may expect. A context with neither, from a bus-core older than `failTransaction()`, is refused with `FailTransactionMissing`.
- What a store and a translation return is checked at runtime too, since a driver's `any` gets past the compiler.
- With `publish`, the guard refuses a context whose `transaction` isn't an object: without `withOutbox()` it's `undefined`, and on a `BusInstance`, which type checks as a context, it's a method.
- Calls in one transaction run in turn, by a `WeakMap` per repository that's keyed by the transaction, since the handlers of one message run at once and share it. A call that fails only rejects once those queued behind it have ended, or a caught `Promise.all()` would commit without them. Two repositories don't wait for each other, which the guide says.
- **`record()` takes the fields that change.** `undefined` removes an optional field, and doesn't compile for another, with or without `exactOptionalPropertyTypes`. In a union type, only fields that are the same in each member can change alone (`StateChanges`). Fields aren't merged deeply, and functions return the whole state.
- `DomainEvent()` is optional. It and `StateChanges` were checked on TypeScript 5.0, 6 and 7. `NoInfer` needs 5.4, so don't use it in a declaration.
- `change()` takes a synchronous function, typed `void | undefined` since `void` accepts an async one. JavaScript callers get `ChangeNotSynchronous`.
- Ids can be personal data, and the bus logs errors with their properties. So an error's text has no id, and `aggregateId` is a getter on a private field.
- A store returns `false` for a conflict and doesn't throw, because a query that fails ends the transaction in Postgres and MongoDB.
- `inMemoryStore()` and `storeChecks()` are for tests, but exported from the root, as only that is exposed.

## Tests

- Fixtures are in `src/test`. `own-transaction.integration.ts` saves without the bus, and `define-repository.integration.ts` on it. They and `store-checks.integration.ts` need Postgres, and `killed-service.integration.ts` kills a process between the save and the publish, and between the commit and the send.
- `storeChecks()` has a test with a store that makes the mistake for each check. Add one with a new check.
- `docs/test/ddd-stores.integration.ts` runs the checks on the stores that the guide shows, each in a transaction of its own and in the bus': pg, Drizzle, Prisma, TypeORM and MongoDB.
- The tutorial is `docs/ddd/tutorial.md`, and builds `examples/ddd-order`.
