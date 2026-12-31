---
title: 2. In Postgres
titleTemplate: 'DDD tutorial: save an aggregate in Postgres | @node-ts/ddd'
description: Save a DDD aggregate in Postgres with plain SQL, in your own transaction, and check that two changes at once can't overwrite each other.
---

# 2. In Postgres

On this page the order is saved in a database, and then two people change it at the same moment. The order itself stays as it is.

## Start Postgres

::: code-group

<<< @/../examples/ddd-order/orders.sql [orders.sql]

<<< @/../examples/ddd-order/compose.yaml [compose.yaml]

:::

```sh
docker compose up -d --wait
```

The first time, this downloads Postgres and creates the table. If it says that port 5433 is already allocated, change it in `compose.yaml` and in `src/postgres.ts` below.

## Write the store

The library needs three queries from you: to load an order, to insert a new one, and to update one.

::: code-group

<<< @/../examples/ddd-order/src/order-store.ts [src/order-store.ts]

<<< @/../examples/ddd-order/src/postgres.ts [src/postgres.ts]

:::

- **The queries run on the client they're given**, which has your transaction open. `inTransaction()` in `postgres.ts` opens one, and sees to it that nothing is lost without an error. With Drizzle or Prisma, you'd use theirs.
- **`version` counts how often the order was saved.** `update()` only changes the row if the version is still the one that was loaded. So if two people change one order at once, the second doesn't overwrite the first.

## Check it

Such mistakes only show when two things happen at once, so `storeChecks()` tries them on your own database:

::: code-group

<<< @/../examples/ddd-order/src/order-store.test.ts [src/order-store.test.ts]

:::

```sh
npm test
```

```text
✔ should load undefined for an id that isn't there …
✔ should load what was inserted …
✔ should load what was inserted earlier in the transaction …
✔ should load what was updated, and leave the others alone …
✔ should return false for an id that is taken, and keep what is there …
✔ should return false when it updates an id that isn't there, and save nothing …
✔ should return false for a version that is no longer the last, and keep what is there …
✔ should keep nothing when the transaction is rolled back …
✔ should let only one of two changes at once through …
✔ should let only one of two inserts of an id at once through …
```

To see what they find, change `version = $5` in the update to `$5 = $5::integer`, so that any version will do. The checks about a version that's no longer the last and about two changes at once then fail, and say what to look for. Change it back before you go on.

## Save an order

The **repository** puts the order and its queries together. `index.ts` places an order and cancels it, as a web shop would:

::: code-group

<<< @/ddd/tutorial/steps/postgres/src/order-repository.ts [src/order-repository.ts]

<<< @/ddd/tutorial/steps/postgres/src/index.ts [src/index.ts]

:::

```sh
npm run dev
```

```text
The order is cancelled [ OrderCancelled { type: 'OrderCancelled', reason: 'Too expensive' } ]
```

`change()` loads the order, calls your function and saves the order. It returns the new state, and the events that the order recorded, which you could log or save in a table.

The order was saved twice, when it was placed and when it was cancelled:

```sh
docker compose exec postgres psql -U postgres -c "select status, version from orders where status = 'cancelled'"
```

```text
… cancelled | 2
```

## Two changes at once

A customer cancels an order at the very moment that their payment arrives. That takes bad luck, so this script helps it along:

::: code-group

<<< @/ddd/tutorial/steps/postgres/src/two-at-once.ts [src/two-at-once.ts]

:::

```sh
npm run build && node dist/two-at-once.js
```

```text
Not cancelled: Order was saved by someone else since it was loaded
The order is paid [ CancellationRefused { type: 'CancellationRefused' } ]
```

The cancellation loaded an order that nobody had paid for, so it looked fine. But when it was to be saved, the order had another version, so nothing of it was. The second time, the order was paid for, and it refused. **The rule in `order.ts` decided**, although the two came at once.

## What you have

- **The rules are in one file**, which knows nothing of databases.
- **Two changes at once can't overwrite each other.** You run the second again, with the order as it is by then.

If that's all you need, you're done: `docker compose down --volumes` removes the database. If other services have to hear what happened to an order, leave it running for the [next page](/ddd/tutorial/handlers).

## See also

- [Saving an aggregate](/ddd/repositories), with other drivers and in a route
- [Concurrent changes and duplicates](/ddd/concurrency)
- [Stores for Drizzle, Prisma, TypeORM and MongoDB](/ddd/stores)
