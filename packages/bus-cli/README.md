# @node-ts/bus-cli

The `bus` command line for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. `bus provision` creates the queues, topics, tables and indexes a bus needs at deploy time, `bus prune` removes the subscriptions it no longer needs, `bus failed` lists and replays dead letters and the messages it stopped trying to send, and `bus generate-message-types` lets it restore Dates, Maps, Sets, bigints and class instances in your messages, with no decorators.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-cli)](https://www.npmjs.com/package/@node-ts/bus-cli)

**[Documentation](https://node-ts.github.io/bus/guide/serializers/message-types)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-cli/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

Add it as a dev dependency of the package that declares your messages. The generator reads your source with your project's own TypeScript when that's version 5 or 6, and with the TypeScript 6 it comes with otherwise, since TypeScript 7 has no API for it.

```sh
npm i -D @node-ts/bus-cli
```

## Usage

Generate the message types of your messages and workflow state:

```sh
npx bus generate-message-types --entry 'src/messages/**/*.ts'
```

This writes `src/message-types.generated.ts`, a plain TypeScript file that exports `messageTypes`. Pass it to every bus that receives these messages:

<!-- <<< @/snippets/message-types.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import { creditCardChargedHandler } from './handlers/credit-card-charged-handler.js'
import { messageTypes } from './message-types.generated.js'

const bus = Bus.configure()
  // Restores the Dates, Maps, Sets, bigints and classes in received messages
  .withMessageTypes(messageTypes)
  .withHandler(creditCardChargedHandler)
  .build()

await bus.initialize()
await bus.start()
```

In a message library that several services share, re-export the generated file from the library's entry, so the services can pass its `messageTypes` to their buses.

Generate the file before every build, and check it in CI:

```json
{
  "scripts": {
    "generate:message-types": "bus generate-message-types --entry 'src/messages/**/*.ts'",
    "prebuild": "npm run generate:message-types",
    "check:message-types": "bus generate-message-types --entry 'src/messages/**/*.ts' --check"
  }
}
```

## Configuration

| Option                 | Default                          | Description                                                                   |
| ---------------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| `-p, --project <path>` | `tsconfig.json`                  | The tsconfig of the project that declares the messages                        |
| `-e, --entry <glob>`   | every file in the project        | Files to read messages and workflow state from. Repeat it for more globs      |
| `-x, --exclude <glob>` |                                  | Files to leave out, even if they match `--entry`. Repeat it for more globs    |
| `-o, --out <path>`     | `src/message-types.generated.ts` | The file to generate                                                          |
| `--check`              |                                  | Writes nothing, and fails if the file is missing or out of date. Use it in CI |
| `--watch`              |                                  | Regenerates the file whenever a source file in the project changes            |

Paths and globs are relative to the current directory.

## Provisioning

The bus creates nothing when a service starts. `bus provision` builds the bus a module exports, before it's built, as a `BusConfiguration` or a function that returns one, and creates everything its transport and persistence need. Run it with deploy credentials, before the service starts:

```sh
npx bus provision dist/bus-configuration.js --export busConfiguration
```

| Option            | Default   | Description                                                                           |
| ----------------- | --------- | ------------------------------------------------------------------------------------- |
| `--export <name>` | `default` | The export to use                                                                     |
| `--dry-run`       |           | Prints what would be provisioned, without connecting to anything or changing anything |
| `--permissions`   |           | Also prints the permissions each adapter needs at runtime, such as an IAM policy      |
| `--json`          |           | Prints a JSON report, described by the exported `ProvisionReport` type                |

## Pruning

Provisioning only adds. Once a new version of a service has rolled out, `bus prune` finds the subscriptions and bindings of its queue to the topics or exchanges of messages it no longer handles, on Amazon SQS, RabbitMQ, Google Cloud Pub/Sub and NATS. It only reports them unless it's given `--apply`, prints them before removing them, removes only what it printed, and never deletes topics, exchanges or queues, or touches other services' queues:

```sh
npx bus prune dist/bus-configuration.js --export busConfiguration --apply
```

| Option                    | Default   | Description                                                                                                                 |
| ------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--export <name>`         | `default` | The export to use                                                                                                           |
| `--apply`                 |           | Removes what's found, after printing it                                                                                     |
| `--allow-empty`           |           | Prunes a bus that handles no message, which is refused otherwise                                                            |
| `--allow-custom-handlers` |           | Prunes a bus with a custom handler that has no `topicIdentifier`, whose messages are sent straight to the queue             |
| `--keep <name>`           |           | Keeps the subscription or binding of a topic or exchange the bus doesn't handle, such as one made by hand. Repeatable       |
| `--allow-missing`         |           | Prunes even though a subscription or binding the bus needs is missing or can't be checked, which is refused otherwise       |
| `--check`                 |           | Removes nothing, and exits with `3` if anything would be removed. If the transport can't prune, it warns and exits with `0` |
| `--json`                  |           | Prints a JSON report, described by the exported `PruneReport` type                                                          |

Run it with the version and exactly the environment the service runs with: an outdated build removes the subscriptions a newer version added. A subscription or binding made by hand with default settings looks like the bus' own, so it's removed unless it's given with `--keep`. A send-only bus or a scheduler is refused. It exits with `1` if anything couldn't be removed, after reporting what was. To roll back, run `bus provision` with the old version.

## Failed messages

`bus failed` lists the messages a service couldn't handle or send, with their errors, replays them once the cause is fixed, or removes them. It never prints a message's body, attributes or address:

- `--source dead-letters`: those in the dead letter queue of its transport, on RabbitMQ, SQS, Google Cloud Pub/Sub, Redis, NATS or Postgres. A replay puts them back in the service's own queue. Those of other services in the same queue are only counted.
- `--source stored`: those that a bus with `withDelayedDelivery({ parkAfterRefusals })` stopped trying to send, since its transport kept refusing them.

```sh
npx bus failed list dist/bus-configuration.js --export busConfiguration --source dead-letters
npx bus failed replay dist/bus-configuration.js --export busConfiguration --source dead-letters --failed-after 2026-12-30T03:00:00Z
npx bus failed list dist/bus-configuration.js --export busConfiguration --source stored
npx bus failed replay dist/bus-configuration.js --export busConfiguration --source stored --all
npx bus failed remove dist/bus-configuration.js --export busConfiguration --source stored --id 0b0a3f6e
```

| Option                                            | Default   | Description                                                                                                                                                     |
| ------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--source <source>`                               |           | Where the messages are, `dead-letters` or `stored`. Required                                                                                                    |
| `--export <name>`                                 | `default` | The export to use                                                                                                                                               |
| `--id <id>`                                       |           | Only the message with this id, or for dead letters this `messageId`. Repeatable                                                                                 |
| `--name <name>`                                   |           | Only messages with this `$name` (`list` and `replay`)                                                                                                           |
| `--failed-after <time>`, `--failed-before <time>` |           | Only dead letters that failed in this time, such as `2026-12-30T03:00:00Z` (`list` and `replay`)                                                                |
| `--all`                                           |           | Replays messages of any name (`replay`)                                                                                                                         |
| `--limit <number>`                                | `100`     | The most messages to list or replay. Replaying takes 100 stored messages or 1,000 dead letters at most, and no `--limit` with `--id`                            |
| `--dry-run`                                       |           | Only prints the messages that would be changed (`replay` and `remove`)                                                                                          |
| `--check`                                         |           | Exits with `3` if any message is found, and with `1` if there may be dead letters that it couldn't see (`list`)                                                 |
| `--errors`                                        |           | Has the JSON include the message of dead letters' errors, which can quote what's in a message                                                                   |
| `--json`                                          |           | Prints a JSON report, described by the exported `DeadLetterListReport`, `DeadLetterChangeReport`, `StoredFailedListReport` and `StoredFailedChangeReport` types |

## Learn more

- [Generating message types](https://node-ts.github.io/bus/guide/serializers/message-types): what the generator reads, the types it supports, its known limits, and generating from code
- [Dates and classes in messages](https://node-ts.github.io/bus/guide/serializers), for how the bus uses the message types
- [Provisioning](https://node-ts.github.io/bus/guide/provisioning): `bus provision`, its JSON report, and checking resources at startup
- [Pruning old queues and subscriptions](https://node-ts.github.io/bus/guide/pruning): `bus prune`, when to run it, and its JSON report
- [Handling dead letters](https://node-ts.github.io/bus/guide/dead-letters): `bus failed --source dead-letters`, what to check before a replay, and what differs on each broker
- [Parked messages](https://node-ts.github.io/bus/guide/delayed-delivery#parked-messages): what `bus failed --source stored` lists, and what to check before replaying or removing it
