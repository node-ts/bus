# Order fulfilment

An online shop's order system: three services on [@node-ts/bus](https://node-ts.github.io/bus), with RabbitMQ and Postgres. The [tutorial](https://node-ts.github.io/bus/tutorial) builds it step by step, and explains it.

- **Sales** takes orders, and hears what happens to them.
- **Billing** charges customers, and refunds them.
- **Shipping** follows each order with a [workflow](https://node-ts.github.io/bus/guide/workflows), which is another name for a saga. It sets the goods aside, asks for the payment, and ships them once they're paid for. After 20 seconds without a payment it cancels the order, and a payment that comes later is refunded.

## Run it

With Docker running:

```sh [Shop]
docker compose up --build
```

The first time, this takes a few minutes. It's ready once every service is waiting:

```text [Shop]
sales-1 | Waiting for messages. Press Ctrl+C to stop.
billing-1 | Waiting for messages. Press Ctrl+C to stop.
shipping-1 | Waiting for messages. Press Ctrl+C to stop.
```

Then place an order from another terminal:

```sh
docker compose exec sales node dist/place-order.js
```

```text [Shop]
sales-1 | Placed order-… for a kettle
shipping-1 | Set a kettle aside for order-…
billing-1 | Charged $45.00 for order-…
sales-1 | order-… is paid
shipping-1 | Shipped a kettle for order-…
sales-1 | order-… is on its way
```

To see an order cancelled and refunded, stop Billing, place another, and start Billing again after 20 seconds:

```sh
docker compose stop billing
docker compose exec sales node dist/place-order.js
```

```text [Shop]
shipping-1 | Put a kettle back, since order-… wasn't paid in time
sales-1 | order-… is cancelled
```

```sh
docker compose start billing
docker compose logs billing
```

```text
billing-1 | Refunded $45.00 for order-…
```

Press Ctrl+C in the Shop terminal to stop it. `docker compose down --volumes` removes the containers and their data.

## Change it

With Node.js 24 or later, run the services on your machine, and only the broker and database in containers:

```sh
npm install
docker compose up -d --wait rabbitmq postgres
npm run provision
npm test
```

Then start each in a terminal of its own, with `npm run dev -w sales`, `npm run dev -w billing` and `npm run dev -w shipping`, and place an order with `npm run order`. After you add a message, a handler or a workflow, run `npm run provision` again.

- **If a port is taken**, change it in both `compose.yaml` and `.env`.
- **To see what fails and is retried**, start Billing with `PAYMENT_PROVIDER=flaky` or `PAYMENT_PROVIDER=down` in front of the command.

## What's in it

| Folder                         | What's there                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `messages`                     | The messages that the services share, with a file for the service that owns them |
| `sales`, `billing`, `shipping` | The services. Each has its own queue, Postgres schema and image                  |

In a service, `src/bus.ts` says what it handles and sends, and `src/index.ts` runs it. It's what [`npm create @node-ts/bus-app`](https://node-ts.github.io/bus/getting-started/create-app) creates, three times.
