# An aggregate

Domain-driven design with [@node-ts/ddd](https://node-ts.github.io/bus/ddd): an order that protects its own rules, and is saved in Postgres. Then [@node-ts/bus](https://node-ts.github.io/bus) publishes what happened to it, in the same transaction. The [tutorial](https://node-ts.github.io/bus/ddd/tutorial) builds it from an empty folder.

With Node.js 24 or later, and Docker running:

```sh
npm install
docker compose up -d --wait
npm test
```

```sh [Shop]
npm run dev
```

```text [Shop]
Waiting for messages. Press Ctrl+C to stop.
Email: thanks for order …, that's 9000 cents
Email: order … is cancelled
```

Press Ctrl+C in the Shop terminal to stop it. `docker compose down --volumes` removes the database.

## What's in it

These files in `src` don't need the bus:

| File             | What it does                                                            |
| ---------------- | ----------------------------------------------------------------------- |
| `order.ts`       | The order, its rules and its domain events. It imports only the library |
| `order-store.ts` | The queries that load and save an order                                 |
| `postgres.ts`    | A transaction of the application's own, in which the queries are tested |

And these do:

| File                  | What it does                                                         |
| --------------------- | -------------------------------------------------------------------- |
| `messages.ts`         | The messages that other services send and get                        |
| `order-repository.ts` | Which message to publish for each domain event                       |
| `order-handlers.ts`   | Cancel an order, and mark it as paid                                 |
| `other-services.ts`   | Stands in for the services that email the customer and take payments |
| `bus.ts`              | Puts it together                                                     |
| `two-at-once.ts`      | Has a payment and a cancellation change one order at the same moment |
