# @node-ts/create-bus-app

Creates a service on [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. You choose the transport and persistence, and plain TypeScript or NestJS, and get a handler, a workflow and their tests, ready to run in Docker.

[![npm](https://img.shields.io/npm/v/@node-ts/create-bus-app)](https://www.npmjs.com/package/@node-ts/create-bus-app)

**[Documentation](https://node-ts.github.io/bus/getting-started/create-app)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/create-bus-app/CHANGELOG.md)

## Installation

Requires Node.js 24 or later. There's nothing to install, since `npm create` downloads and runs it.

## Usage

```sh
npm create @node-ts/bus-app
```

It asks for a name, a framework, a transport and a persistence, creates the service in a new directory, and prints the commands that run it. To answer up front, such as in a script:

```sh
npm create @node-ts/bus-app my-service -- --transport rabbitmq --persistence postgres
```

Add `--framework nestjs` for a [NestJS](https://node-ts.github.io/bus/guide/nestjs) application.

## Configuration

| Option                     | Choices                                                         | Description                                          |
| -------------------------- | --------------------------------------------------------------- | ---------------------------------------------------- |
| `[directory]`              |                                                                 | Where to create the service, which is named after it |
| `-f, --framework <name>`   | `none` (default), `nestjs`                                      | What it's built on                                   |
| `-t, --transport <name>`   | `postgres`, `rabbitmq`, `sqs`, `redis`, `nats`, `google-pubsub` | What it sends and receives messages with             |
| `-p, --persistence <name>` | `postgres`, `mysql`, `mongodb`                                  | Where it keeps workflows and messages to send later  |

Without a terminal to ask in, all but `--framework` are required. It never overwrites a file.

## Learn more

- [Creating a service with create-bus-app](https://node-ts.github.io/bus/getting-started/create-app)
- [Handling messages](https://node-ts.github.io/bus/getting-started/handling-messages)
- [Transports](https://node-ts.github.io/bus/transports) and [persistence](https://node-ts.github.io/bus/persistence)
