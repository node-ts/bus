---
title: 3. In Postgres
description: Save a DDD aggregate in Postgres with plain SQL, in the same transaction as its events, and check that two changes at once can't overwrite each other.
---

# 3. In Postgres

An order that's saved while its event is lost is never emailed about. An event about an order that wasn't saved is worse. On this page both are saved in one database transaction. The order, the repository and the handler stay as they are.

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

The repository needs three queries from you: to load an order, to insert a new one, and to update one.

::: code-group

<<< @/../examples/ddd-order/src/order-store.ts [src/order-store.ts]

<<< @/../examples/ddd-order/src/postgres.ts [src/postgres.ts]

:::

- **`postgresTransaction(ctx)`** runs a query in the transaction that the bus opened for the message. A query on a connection of your own would be saved even if the message fails.
- **`version` counts how often the order was saved.** `update()` only changes the row if the version is still the one that was loaded. So if two messages change one order at once, the second doesn't overwrite the first.

## Check it

Such mistakes only show when two things happen at once, so `storeChecks()` tries them on your own database:

::: code-group

<<< @/../examples/ddd-order/src/order-store.test.ts [src/order-store.test.ts]

:::

Tell the bus to use Postgres. The highlighted lines are the ones that changed:

::: code-group

<<< @/../examples/ddd-order/src/bus.ts{5-6,8,11-14} [src/bus.ts]

:::

```sh
npm test
```

```text
✔ should load undefined for an id that isn't there …
✔ should load what was inserted …
✔ should load what was updated, and leave the others alone …
✔ should return false for an id that is taken, and keep what is there …
✔ should keep nothing when the transaction is rolled back …
✔ should let only one of two changes at once through …
```

To see one fail, remove `and version = $5` from the update.

## Run it

::: code-group

```sh [Shop]
npm run dev
```

:::

::: code-group

```text [Shop]
Waiting for messages. Press Ctrl+C to stop.
Email: thanks for order …, that's 9000 cents
Email: order … is cancelled
```

:::

It looks the same, but now the order is in the database. It was saved twice, when it was placed and when it was cancelled:

```sh
docker compose exec postgres psql -U postgres -c "select status, version from orders where status = 'cancelled'"
```

```text
… cancelled | 2
```

Press Ctrl+C in the Shop terminal, and remove the database:

```sh
docker compose down --volumes
```

## What you have

- **The rules are in one file**, which knows nothing of messages or databases.
- **An order and its events are saved together.** If the process stops halfway, the message is handled again. If it stops after the order was saved, the events were saved with it, and are sent when a service starts again.
- **Two changes at once can't overwrite each other.** The bus handles the second again, with the order as it is by then.

## See also

- [Several aggregates and workflows](/ddd/workflows), for what to do when nobody pays
- [Concurrent changes and duplicates](/ddd/concurrency)
- [Stores for Drizzle, Prisma, TypeORM and MongoDB](/ddd/stores)
