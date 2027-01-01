# @node-ts/create-bus-app

## 2.6.0

### Minor Changes

- 4639fa0: A new service can use Google Cloud Pub/Sub, with `--transport google-pubsub`. It runs on Google's emulator until you give it a project (#543).

## 2.5.0

### Minor Changes

- d22bd94: New services can run on NATS: `npm create @node-ts/bus-app my-service -- --transport nats --persistence postgres` (#349).

### Patch Changes

- 7928a89: New services declare their messages with `defineCommand()` and `defineEvent()`, and name their fields where they're created (#528).

## 2.4.0

### Minor Changes

- 89295c7: New services can use MySQL as their persistence, with `--persistence mysql` (#519).

## 2.3.0

### Patch Changes

- f54e741: Add an `AGENTS.md` for coding agents: `@node-ts/bus-core` has one on how to write messages, handlers, workflows and their tests, and a new service from `create-bus-app` has one that leads to it. Mention `node_modules/@node-ts/bus-core/AGENTS.md` in the `AGENTS.md` of an application you have (#513).

## 2.2.0

### Minor Changes

- e8b71fa: Apps created with NestJS have a `health.controller.ts`, which answers `/health/live` and `/health/ready` from `bus.health()`, for the health probes of Kubernetes and others (#382).
- c0a2a99: New services stop within 25 seconds, with `withShutdownTimeout()` (#383).
- d22112f: New services don't start when the topic or exchange of a message they list with `withSentMessages()` is missing, on a transport that has one for each message (#483). On SQS, a deployed service needs the `sns:GetTopicAttributes` permission for that, which `bus provision --permissions` prints.

## 2.1.0

### Minor Changes

- 0ec97d8: `npm create @node-ts/bus-app` can create a NestJS application: choose NestJS when it asks for a framework, or pass `--framework nestjs`. Without `--framework`, a command that gives the directory, transport and persistence creates the same plain TypeScript service as before.

  A service on Redis now lists `redis` in its `package.json`, with either framework, so that it works when installed with yarn.

### Patch Changes

- b26fcee: New services start on version 2.1 of the `@node-ts` packages.
- 7bef0ae: Links in the README, and in `bus prune --help`, lead to the documentation's new pages and use their titles. Nothing else changes.

## 2.0.0

### Minor Changes

- 25f6698: Add `@node-ts/create-bus-app` (#269). `npm create @node-ts/bus-app` creates a TypeScript service on Postgres, RabbitMQ, Amazon SQS or Redis, with Postgres or MongoDB as its persistence. It has a handler, a workflow with a timeout, tests of both, and a Dockerfile and Docker Compose file to run it. See [Creating a service](https://node-ts.github.io/bus/getting-started/create-app).

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
