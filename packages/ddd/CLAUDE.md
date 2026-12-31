# ddd

Saves aggregates and publishes their domain events in the bus' transaction. Read the root `CLAUDE.md` first. Consumer docs: `docs/ddd.md` and `docs/ddd/`.

## Design

- **The bus doesn't know this package.** Nothing in bus-core, an adapter or their docs may need it. It has no dependencies either: `UnitOfWork`, `StoreContext` and `IntegrationEvent` describe what it uses of the bus, and `src/test` and `docs/test` check that they fit the real one.
- It isn't in the `linked` group of `.changeset/config.json`, so it has versions of its own.
- **No change or event may be lost without an error.** `defineRepository()` translates the events before it saves, and closes the aggregate, so that an event recorded later throws `AggregateAlreadySaved`. A change that can't be kept calls the public `ctx.returnMessage()` before it throws, or in `bus.transaction()` `ctx.failTransaction()`, so nothing is committed even if the caller catches the error. They aren't called for `AggregateAlreadyExists`, `AggregateNotFound` or an error of the aggregate's own, which a caller may expect. A context with neither, from a bus-core older than `failTransaction()`, is refused with `FailTransactionMissing`.
- What a store and a translation return is checked at runtime too, since a driver's `any` gets past the compiler.
- The guard refuses a context whose `transaction` isn't an object: without `withOutbox()` it's `undefined`, and on a `BusInstance`, which type checks as a context, it's a method.
- Calls in one transaction run in turn, by a `WeakMap` per repository that's keyed by the transaction, since the handlers of one message run at once and share it. A call that fails only rejects once those queued behind it have ended, or a caught `Promise.all()` would commit without them. Two repositories don't wait for each other, which the guide says.
- `change()` takes a synchronous function, typed `void | undefined` since `void` accepts an async one. JavaScript callers get `ChangeNotSynchronous`.
- Ids can be personal data, and the bus logs errors with their properties. So an error's text has no id, and `aggregateId` is a getter on a private field.
- A store returns `false` for a conflict and doesn't throw, because a query that fails ends the transaction in Postgres and MongoDB.
- `inMemoryStore()` and `storeChecks()` are for tests, but exported from the root, as only that is exposed.

## Tests

- Fixtures are in `src/test`. `define-repository.integration.ts` and `store-checks.integration.ts` need Postgres, and `killed-service.integration.ts` kills a process between the save and the publish, and between the commit and the send.
- `storeChecks()` has a test with a store that makes the mistake for each check. Add one with a new check.
- `docs/test/ddd-stores.integration.ts` runs the checks on the stores that the guide shows: pg, Drizzle, Prisma, TypeORM and MongoDB.
- The tutorial is `docs/ddd/tutorial.md`, and builds `examples/ddd-order`.
