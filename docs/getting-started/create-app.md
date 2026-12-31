---
title: Creating a service with create-bus-app
description: Create a TypeScript service on a broker and a database with npm create @node-ts/bus-app, and run it.
---

# Creating a service with create-bus-app

`npm create @node-ts/bus-app` creates a TypeScript service that runs on the transport and persistence you choose, with a handler, a workflow and tests of both. Start here for a new service. To add the bus to an application you have, start with [Installation](/getting-started/installation).

<Steps>

1. **Create it**

   ```sh
   npm create @node-ts/bus-app
   ```

   It asks for a name, a framework, a [transport](/transports) and a [persistence](/persistence), and creates the service in a new directory. The framework is none, for plain TypeScript, or [NestJS](#with-nestjs).

2. **Run it**

   The command ends with what to run next. It needs Docker, for the broker and database. For RabbitMQ and Postgres:

   ```sh
   cd my-service
   npm install
   docker compose up -d --wait rabbitmq postgres
   npm run provision
   npm run dev
   ```

   Then send it a command from another terminal, with `npm run send`. It reserves a room, and releases it 10 seconds later:

   ```
   Waiting for messages. Press Ctrl+C to stop.
   Reserved room-1 for booking 1f0c6e0e-…
   Released room-1, since booking 1f0c6e0e-… wasn't paid
   ```

3. **Make it yours**

   Replace the messages, the handler and the workflow with your own. The service's `README.md` says what each file does, its `AGENTS.md` tells [coding agents](/getting-started/installation#with-a-coding-agent) how to work on it, and [Handling messages](/getting-started/handling-messages) explains the code.

</Steps>

`npm run provision` creates the service's queues and tables. The service never does that itself, so run it again when you add a message, a handler or a workflow, and before each deploy. [Provisioning](/guide/provisioning) says why. When you send a new message, add it to `withSentMessages()` too. The service doesn't start if the topic or exchange of a message listed there is missing, which on SQS [needs the `sns:GetTopicAttributes` permission](/guide/provisioning#checking-the-messages-a-bus-sends) once it's deployed, and on Google Cloud Pub/Sub [`roles/pubsub.viewer`](/transports/google-pubsub#runtime-permissions).

## With NestJS

Choose NestJS as the framework, or pass `--framework nestjs`, for a [Nest](https://nestjs.com) application that reserves the same rooms. It follows what `nest new` creates, with [`BusModule`](/guide/nestjs) in its root module, a class handler, a workflow made of functions, and tests that run with Nest's testing module and Vitest. It needs Node.js 24.15 or later. Two of the commands differ:

- `npm run start:dev` runs it, and restarts it when you change the code.
- `curl -X POST http://localhost:3000/rooms/room-1/reservations` asks it for a room, instead of `npm run send`. A controller sends the command.

After you add a message, a handler or a workflow, run `npm run provision`, then type `rs` and Enter where `start:dev` runs, to restart it.

## Running it in containers

```sh
docker compose up --build
```

This runs everything in containers: the broker and database, a container that provisions, and then the service. Run `npm install` before it, since the image is built from `package-lock.json`. `npm run send`, or `curl` with NestJS, works here too. `docker compose down --volumes` removes the containers and what's in them. Docker Compose doesn't read `.env.local`, so what's only there doesn't reach the containers.

## Settings

The service reads its settings from environment variables. On your machine they come from `.env`, which is committed and only has settings for the containers on `localhost`. Put secrets, and settings of your own, in `.env.local`, which git ignores and which is read first.

## In a script

Without a terminal, such as in a script or when an agent runs it, give the directory, transport and persistence:

```sh
npm create @node-ts/bus-app my-service -- --transport rabbitmq --persistence postgres
```

npm needs the `--` before the options. For NestJS, add `--framework nestjs`. The exit code is `0` once the service is created, `1` if it can't be, such as when the directory isn't empty, and `2` for an option that's wrong or missing. It never overwrites a file.

| Option                | Choices                                                                                                                                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--framework`, `-f`   | `none` (the default) or `nestjs`                                                                                                                                                                                                |
| `--transport`, `-t`   | `postgres`, `rabbitmq`, `sqs` (on [LocalStack](/transports/amazon-sqs#running-sqs-locally) in development), `redis`, `nats` or `google-pubsub` (on its [emulator](/transports/google-pubsub#running-it-locally) in development) |
| `--persistence`, `-p` | `postgres`, `mysql` or `mongodb`                                                                                                                                                                                                |

**Azure Service Bus isn't a choice**, because its emulator needs about 2 GB of memory, a SQL Server container and your agreement to the licences of both, and code that a real namespace doesn't. To use it, choose another transport and replace `createTransport()` in `src/transport.ts`, as [Azure Service Bus](/transports/azure-service-bus) shows.

**Google Cloud Pub/Sub needs no account in development**, since the service runs on Google's emulator. That's a download of about 450 MB. It loses everything when it stops, so run `npm run provision` after you start it again. The service's `README.md` says how to use a real project, with [credentials](/transports/google-pubsub#credentials) that Google's client finds by itself.

The service uses npm. With another package manager, change the `Dockerfile` to install with it.

## See also

- [Tutorial](/tutorial), which builds three of these services that work together
- [Handling messages](/getting-started/handling-messages)
- [NestJS](/guide/nestjs)
- [Workflows](/guide/workflows) and their [timeouts](/guide/workflows/timeouts)
- [Testing](/guide/testing)
- [Shutting down cleanly](/getting-started/shutting-down)
