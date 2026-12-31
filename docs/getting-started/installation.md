---
title: Installation
description: Install @node-ts/bus-core and @node-ts/bus-messages in a TypeScript project, and start a message bus that handles events and commands in memory.
---

# Installation

This page installs @node-ts/bus, a service bus that runs inside your application, and starts one that runs entirely in memory. There are three ways to start:

- **To add the bus to an application, or try it quickly**, stay on this page, then go on to [Handling messages](/getting-started/handling-messages).
- **To create a new service** that already runs on a broker and a database, use [`npm create @node-ts/bus-app`](/getting-started/create-app).
- **To learn how services work together**, follow the [tutorial](/tutorial), which builds three of them step by step.

**@node-ts/bus** needs Node.js 24 or later.

<Steps>

1. **Set up a TypeScript project**

   Skip this if you have one. In an empty folder, create a `package.json`. With `"type": "module"`, Node.js runs the code as ES modules, which the top-level `await` in these pages needs:

   ```json
   {
     "name": "reservations",
     "private": true,
     "type": "module"
   }
   ```

   Then add a `tsconfig.json` that compiles `src` to `dist`:

   ```json
   {
     "compilerOptions": {
       "module": "nodenext",
       "target": "es2022",
       "types": ["node"],
       "strict": true,
       "rootDir": "src",
       "outDir": "dist"
     },
     "include": ["src"]
   }
   ```

   And install TypeScript, with the types of Node.js:

   ::: code-group

   ```sh [npm]
   npm i -D typescript @types/node
   ```

   ```sh [pnpm]
   pnpm add -D typescript @types/node
   ```

   ```sh [yarn]
   yarn add -D typescript @types/node
   ```

   :::

2. **Install the packages**

   `@node-ts/bus-core` is the bus, and `@node-ts/bus-messages` has the base classes for your messages. No package is called just `@node-ts/bus`, which is the name of the project.

   ::: code-group

   ```sh [npm]
   npm i @node-ts/bus-core @node-ts/bus-messages
   ```

   ```sh [pnpm]
   pnpm add @node-ts/bus-core @node-ts/bus-messages
   ```

   ```sh [yarn]
   yarn add @node-ts/bus-core @node-ts/bus-messages
   ```

   :::

3. **Configure and start the bus**

   Configure the bus when your application starts, then build, initialize and start it. In `src/index.ts`:

   <<< @/snippets/installation.ts

4. **Run it**

   ```sh
   npx tsc
   node dist/index.js
   ```

   It waits for messages until you press Ctrl+C. The next page, [Handling messages](/getting-started/handling-messages), sends it one.

</Steps>

::: tip CommonJS
In a project without `"type": "module"`, wrap the code that uses `await` in an `async` function, or TypeScript reports an error such as TS1309. That goes for the code on the next pages too, the test included:

<<< @/snippets/commonjs.ts
:::

This bus uses an in-memory queue, so it can only receive messages that it sends itself, and loses them when the process stops. That's useful for development and tests. In production, [configure a transport](/transports) so that your application can be distributed and survive restarts.

## Messages with Dates and classes

Messages travel as JSON, so strings, numbers, booleans, and plain objects and arrays of them need nothing more. For a field that JSON can't restore, such as a `Date`, [generate message types](/guide/serializers#when-you-need-message-types) and pass them to the bus. You don't have to remember which fields need them: registering a handler for such a message doesn't compile without them, and the error names the field.

::: tip Plain JavaScript
Without TypeScript nothing is checked, so a `Date` arrives as an ISO string. Use strings for dates, and plain objects.
:::

## With a coding agent

`@node-ts/bus-core` comes with a short guide for coding agents: how to write messages, handlers, workflows and their tests, and the mistakes to avoid. An agent won't look for it by itself, so mention it in the `AGENTS.md` of your project, or in `CLAUDE.md` for Claude Code:

```md
Before you write a message, handler, workflow or test for @node-ts/bus, read `node_modules/@node-ts/bus-core/AGENTS.md`.
```

A service made by [`npm create @node-ts/bus-app`](/getting-started/create-app) already has an `AGENTS.md` that does. For the rest of the docs, [llms.txt](https://node-ts.github.io/bus/llms.txt) lists every page, and each has a markdown version at its address with `.md` added.

## See also

- [Tutorial](/tutorial), to build a system of several services step by step
- [Handling messages](/getting-started/handling-messages), to receive your first message
- [Dates and classes in messages](/guide/serializers), for messages with Dates, Maps and classes
- [Transports](/transports), to run on RabbitMQ, Amazon SQS, Azure Service Bus, Google Cloud Pub/Sub, Redis, NATS or Postgres
