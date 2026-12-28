---
title: Broker and database
description: Continue the getting started app on RabbitMQ and Postgres with Docker Compose, provisioning, and what connection errors mean.
next:
  text: Shutting down cleanly
  link: /getting-started/shutting-down
---

# Broker and database

The app from [Handling messages](/getting-started/handling-messages) runs on the in-memory queue, so it only receives messages it sends itself and loses them when it stops. This page keeps the hotel booking app and runs it on RabbitMQ and Postgres instead. It starts the two containers with Docker Compose, provisions what the bus needs, runs the app, stops it, and explains what a wrong host, port or password looks like.

<Steps>

1. **Start RabbitMQ and Postgres**

   Add a `docker-compose.yml` at the root of the project:

   ```yaml
   services:
     rabbitmq:
       image: rabbitmq:4.3-management
       ports:
         - '5672:5672'
         - '15672:15672'
       volumes:
         - rabbitmq-data:/var/lib/rabbitmq
       healthcheck:
         test: ['CMD', 'rabbitmq-diagnostics', '-q', 'ping']
         interval: 5s
         timeout: 5s
         retries: 30

     postgres:
       image: postgres:16
       environment:
         POSTGRES_PASSWORD: password
       ports:
         - '5432:5432'
       volumes:
         - postgres-data:/var/lib/postgresql/data
       healthcheck:
         test: ['CMD-SHELL', 'pg_isready -U postgres']
         interval: 5s
         timeout: 5s
         retries: 30

   volumes:
     rabbitmq-data:
     postgres-data:
   ```

   Start them and wait until both report healthy:

   ```sh
   docker compose up -d --wait
   ```

   The management UI is at http://localhost:15672, with the default user and password `guest`. Postgres is on port 5432 with user `postgres` and password `password`. These credentials are for local development only.

2. **Install the adapters**

   `@node-ts/bus-rabbitmq` is the transport that reads RabbitMQ, and `@node-ts/bus-postgres` is the persistence that stores workflow state and delayed messages in Postgres.

   ::: code-group

   ```sh [npm]
   npm i @node-ts/bus-rabbitmq @node-ts/bus-postgres
   ```

   ```sh [pnpm]
   pnpm add @node-ts/bus-rabbitmq @node-ts/bus-postgres
   ```

   ```sh [yarn]
   yarn add @node-ts/bus-rabbitmq @node-ts/bus-postgres
   ```

   :::

3. **Configure the bus to use RabbitMQ and Postgres**

   Replace `src/index.ts` with:

   <<< @/snippets/broker-and-database.ts#local

   Each service needs its own `queueName` and `deadLetterQueueName`. `withSentMessages(RoomReserved)` tells provisioning that `RoomReserved` is published by a handler as well as handled elsewhere, so its exchange is created. `withAutoProvision()` creates the queues, exchanges, bindings and tables when the bus initializes. It's for local development: in a deployed environment, provision them before the service starts, as the next section shows.

4. **Run it**

   ```sh
   npx tsc
   node dist/index.js
   ```

   It prints `Reserved room 63a65cf0-… for booking 12b85a56-…` and waits for more messages until you press Ctrl+C. The message now goes through RabbitMQ, and the bus' state is kept in Postgres, so another instance of the service can handle the next one.

5. **Provision in deployed environments**

   Take out `.withAutoProvision()` and move the configuration into a module of its own, so `bus provision` builds the same bus the service runs:

   <<< @/snippets/broker-and-database.ts#configuration

   Then build the bus from it in `src/main.ts`:

   <<< @/snippets/broker-and-database.ts#provisioned

   Install the CLI as a development dependency and run `bus provision` in your deploy pipeline before the new version of the service starts:

   ::: code-group

   ```sh [npm]
   npm i -D @node-ts/bus-cli
   npx bus provision dist/bus-configuration.js --export busConfiguration
   ```

   ```sh [pnpm]
   pnpm add -D @node-ts/bus-cli
   pnpm exec bus provision dist/bus-configuration.js --export busConfiguration
   ```

   ```sh [yarn]
   yarn add -D @node-ts/bus-cli
   yarn bus provision dist/bus-configuration.js --export busConfiguration
   ```

   :::

   Provisioning is idempotent, so it's safe to run on every deploy. If you start a service before its infrastructure is provisioned, `initialize()` fails at once with `ResourcesNotProvisioned` and names what's missing, rather than waiting for the first message. The service's runtime credentials don't need permission to create anything. See [Provisioning](/guide/provisioning) for exporting the configuration, pruning and permissions.

6. **Stop it and clean up**

   Press Ctrl+C in the app's terminal. The bus finishes the message it's handling, then stops, and the process exits.

   Stop the containers while keeping their data:

   ```sh
   docker compose stop
   ```

   Remove the containers but keep the volumes:

   ```sh
   docker compose down
   ```

   Remove everything, including the messages and database rows:

   ```sh
   docker compose down -v
   ```

   Start them again with `docker compose up -d --wait`. Messages and workflow state left in the volumes are still there.

</Steps>

## When the connection settings are wrong

The app connects when `bus.initialize()` runs, in step 4. The first connection isn't retried, so a wrong setting rejects startup straight away instead of letting the app wait for messages it can't receive. Fix the setting, then start the app again.

| Setting                         | What you see                                                                                                                            | What to check                                                                                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RabbitMQ host or port           | Startup rejects with `ECONNREFUSED` or `ENOTFOUND` for the host and port in the connection string                                       | Run `docker compose ps` and check both services are healthy. The host is `localhost` and the port is `5672`. From inside another container use the service name `rabbitmq` and port `5672`. |
| RabbitMQ user or password       | RabbitMQ closes the connection with `ACCESS_REFUSED` or `NOT_ALLOWED`, logging that login was refused                                 | Check the user and password in `connectionString`. The local container uses `guest`/`guest`; the URL encodes special characters in a password.                    |
| Postgres host or port           | The query fails with `ECONNREFUSED` or `ENOTFOUND` for the host and port in `connection.connectionString`                               | Run `docker compose ps` and check the `postgres` service is healthy. The host is `localhost` and the port is `5432`. From another container use `postgres` and `5432`. |
| Postgres user or password       | Postgres replies with code `28P01`, `password authentication failed for user "…"`                                                       | Check the user and password in `connection.connectionString`. The local container's user is `postgres` and its password is `password`.                            |
| Postgres database               | Postgres replies with code `3D000`, `database "…" does not exist`                                                                       | The local container creates the database `postgres`. Use it in the URL, or create the one you named.                                                              |
| Missing queues, exchanges or tables | `ResourcesNotProvisioned` at startup, listing the resources that are missing                                                        | Run `bus provision` with the same configuration and environment as the service, or use `.withAutoProvision()` locally and restart.                               |
| RabbitMQ unreachable after startup | `RabbitMqConnectionRecoveryFailed` once reconnecting has been retried as configured                                                   | Check the broker is reachable, or raise `connectionRecovery.maxRetries` in the `RabbitMqTransportConfiguration`.                                                   |

The connection string is passed to the driver, so its errors name the host, port or Postgres code. If the app is running in a container too, `localhost` is that container, not the broker or database container next to it.

## See also

- [RabbitMQ](/transports/rabbitmq) and [Postgres](/persistence/postgres), for their configuration, provisioning and runtime permissions
- [Provisioning](/guide/provisioning), for `bus provision`, `withAutoProvision()` and pruning
- [Shutting down cleanly](/getting-started/shutting-down), for what happens when the process receives Ctrl+C or `SIGTERM`
- [Distributed services](/guide/distributed-services), for splitting the app into services that share a broker and database
