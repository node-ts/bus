# An aggregate

Domain-driven design with [@node-ts/ddd](https://node-ts.github.io/bus/ddd): an order that protects its own rules, saved in Postgres in the same transaction as the events that [@node-ts/bus](https://node-ts.github.io/bus) publishes about it. The [tutorial](https://node-ts.github.io/bus/ddd/tutorial) builds it from an empty folder.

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

| File in `src`           | What it does                                                            |
| ----------------------- | ----------------------------------------------------------------------- |
| `order.ts`              | The order, its rules and its domain events. It imports only `Aggregate` |
| `messages.ts`           | The messages that other services send and get                           |
| `order-repository.ts`   | Which message to publish for each domain event                          |
| `order-store.ts`        | The queries that load and save an order                                 |
| `order-handlers.ts`     | Cancel an order, and mark it as paid                                    |
| `other-services.ts`     | Stands in for the services that email the customer and take payments    |
| `bus.ts`, `postgres.ts` | Put it together                                                         |
| `two-at-once.ts`        | Has a payment and a cancellation change one order at the same moment    |
