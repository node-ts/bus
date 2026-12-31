---
title: Provisioning
description: Create the queues, topics, subscriptions, tables and indexes a bus needs at deploy time with bus provision, so services run without permission to create anything.
---

# Provisioning

A bus needs infrastructure before it can run: a queue, a topic or exchange for each message and the subscriptions between them, and tables or collections for workflow state and delayed messages. **The bus doesn't create any of it when the service starts.** You create it at deploy time, with deploy credentials, and the service runs with only the permissions it needs to send, receive and store. This page covers provisioning with `bus provision`, how a service checks its resources when it starts, and creating them at startup for local development and tests.

## What gets provisioned

Everything is worked out from the bus' configuration: its transport, persistence, handlers, workflows, custom handlers, message types and the messages it says it sends.

| Adapter                                                         | Provisions                                                                                                                                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [Amazon SQS](/transports/amazon-sqs#provisioning)               | An SNS topic per message, the service queue and dead letter queue, a subscription per handled message, and the queue's access policy         |
| [RabbitMQ](/transports/rabbitmq#provisioning)                   | A fanout exchange per message, the service queue with its retry and dead letter queues, and the bindings                                     |
| [Azure Service Bus](/transports/azure-service-bus#provisioning) | A topic per message, the service queue and dead letter queue, and a subscription per handled message that forwards into the queue            |
| [Google Cloud Pub/Sub](/transports/google-pubsub#provisioning)  | A topic per message, a topic and subscription each for the service queue and the dead letter queue, and a subscription per handled message   |
| [Postgres transport](/transports/postgres#provisioning)         | The schema, the messages, queues, subscriptions and dead letters tables, the service's queue, and a subscription per handled message         |
| [Redis](/transports/redis#provisioning)                         | The service queue's stream and its consumer group, and the queue in the subscription set of each handled message                             |
| [NATS](/transports/nats#provisioning)                           | A stream for messages, one for the service's queue and one for dead letters, and the service's consumers, with a subject per handled message |
| [Postgres](/persistence/postgres#provisioning)                  | The schema, a table per workflow state with indexes on its lookups, and the outgoing messages table                                          |
| [MySQL and MariaDB](/persistence/mysql#provisioning)            | The database, a table per workflow state with indexes on its lookups, and the outgoing messages and inbox tables                             |
| [MongoDB](/persistence/mongodb#provisioning)                    | A collection per workflow state with indexes on its lookups, and the outgoing messages collection                                            |

A topic or exchange is provisioned for every message the bus handles, and every message in the [message types](/guide/serializers/message-types) passed to `withMessageTypes()`, other than workflow state. That includes messages with a [schema](/guide/messages/schemas#using-it-with-the-rest-of-the-bus), which have an entry too. That way a service that sends a message doesn't depend on the service that handles it being deployed first. The in-memory queue and persistence have nothing to provision.

The bus can't see which other messages your handlers send, so on a transport with a topic or exchange per message (SQS, RabbitMQ, Azure Service Bus and Google Cloud Pub/Sub), **list what the bus sends with `withSentMessages()`**, unless it's in its message types:

<<< @/snippets/provisioning.ts#sent-messages

Without it, the topic of `RoomReserved` isn't provisioned and the service isn't allowed to publish to it. The publish then rejects with an error that names the message and the fix, and the command is retried and then dead-lettered. With the [outbox](/guide/outbox), the publish resolves, and the error is only logged once the bus sends what it stored. It matters most on a send-only bus, which provisions nothing but the topics or exchanges of what it sends. `bus provision` [looks for what you forgot](#finding-unlisted-messages) in the module's source, and logs a warning when a bus has neither message types nor `withSentMessages()`. If the bus really sends nothing else, call it with no arguments. The fields of these messages aren't checked, since it's their receiver that restores them.

A service that only sends, such as an API, adds `asSendOnly()`. It then has no queue or subscriptions, and is never started: call `initialize()`, then `send()` or `publish()`.

<<< @/snippets/provisioning.ts#send-only

The topics of [custom handlers](/guide/messages/system-messages) belong to another system, so they're subscribed to but never created.

Provisioning is idempotent: what exists is left as it is and what's missing is created, so it can run on every deploy. It never deletes anything. The Postgres persistence adds a column to its outgoing messages table when a bus starts to [park messages](/persistence/postgres#parked-messages). To remove the subscriptions and bindings of messages a service no longer handles, [prune](/guide/pruning) it after a rollout.

## Exporting the bus configuration

`bus provision` builds the same bus your service runs. Export its configuration, before it's built, from a module of its own, as a `BusConfiguration` or a function, sync or async, that returns one:

<<< @/snippets/provisioning.ts#module

The service builds the same configuration when it starts:

<<< @/snippets/provisioning.ts#start

A bus that a framework builds, such as one registered with [`@node-ts/bus-nestjs`](/guide/nestjs#provisioning), can be exported built but not initialized instead, or as a function that returns one.

## Running bus provision

`bus provision` comes with `@node-ts/bus-cli`. Run it in your deploy pipeline, with credentials that can create the resources, before the new version of the service starts:

```sh
npm i -D @node-ts/bus-cli
npx bus provision dist/bus-configuration.js --export busConfiguration
```

It imports the module, builds the bus, provisions it and disposes it. It never initializes or starts the bus, so no messages are handled. Importing the module runs its top-level code, even with `--dry-run`, so keep side effects such as opening connections or starting a server out of the module that exports the configuration. The module is loaded with `import()`, so it can be JavaScript, or TypeScript that Node runs by stripping its types. For TypeScript that needs compiling, build it first, or run the command with a loader, such as `node --import tsx ./node_modules/@node-ts/bus-cli/bus.mjs provision src/bus-configuration.ts`.

| Option                    | Description                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `--export <name>`         | The export to use. `default` by default.                                                                                                 |
| `--dry-run`               | Prints what would be provisioned, without connecting to anything or changing anything. It doesn't check what exists.                     |
| `--permissions`           | Also prints the permissions each adapter needs at runtime, such as an IAM policy for SQS and SNS.                                        |
| `--json`                  | Prints a JSON report instead of a plan to read.                                                                                          |
| `--strict`                | Provisions nothing when the code [sends a message the bus wasn't told about](#finding-unlisted-messages), or when that can't be checked. |
| `--entry <path>`          | The module's TypeScript source, one file, when it can't be found from its `tsconfig.json` or source map.                                 |
| `--no-sent-message-check` | Doesn't [look for messages the bus wasn't told about](#finding-unlisted-messages).                                                       |

The exit code is `0` on success, `1` if the module can't be loaded, provisioning fails or `--strict` couldn't check, `2` for invalid options, such as an `--entry` that doesn't exist or doesn't export the bus, and `3` if `--strict` finds a message the bus wasn't told about.

A dry run with `--permissions` is a quick way to review a change, or to write the infrastructure yourself:

```sh
npx bus provision dist/bus-configuration.js --export busConfiguration --dry-run --permissions
```

```txt
Plan for the bus in dist/bus-configuration.js. Nothing was changed.

PostgresPersistence (9 resources)
  postgres-schema  workflows
  postgres-table   "workflows"."outgoing_messages"
  postgres-index   outgoing_messages_available_at_idx
  postgres-index   outgoing_messages_replies_available_at_idx
  postgres-table   "workflows"."inbox"
  postgres-index   inbox_processed_at_idx
  ...

SqsTransport (7 resources)
  sns-topic         arn:aws:sns:us-east-1:123456789012:reservations-reserve-room
  sqs-queue         arn:aws:sqs:us-east-1:123456789012:dlq
  sqs-queue         arn:aws:sqs:us-east-1:123456789012:reservations-service
  ...

  Runtime permissions (iam-policy):
    {
      "Version": "2012-10-17",
      ...
```

### Finding unlisted messages

On a transport with a topic or exchange per message, `bus provision` then reads the TypeScript source of the module it's given. It follows the exported configuration to its handlers and workflows, and what they use, and warns about each message they send that the bus doesn't handle, list or have a message type for:

```txt
Warning: The code sends a message that the bus wasn't told about:
  reservations/room-reserved  src/handlers/reserve-room-handler.ts:10
No topic or exchange is provisioned for it, so sending it fails, unless something else creates one that this service may send to. If this bus sends it, add it to withSentMessages() where the bus is configured.
```

Another service that handles the message can have created its topic, so a service that's warned about may work today. It depends on that service being provisioned first, and on SQS, Azure Service Bus and Google Cloud Pub/Sub, on permissions that `--permissions` doesn't print.

The bus is provisioned by the time it warns. To stop a pull request or a deploy instead, run it with `--strict` where the source is, such as in CI. With `--dry-run` it connects to nothing:

```sh
npx bus provision dist/bus-configuration.js --export busConfiguration --dry-run --strict
```

It finds the source of a compiled module from the nearest `tsconfig.json`, or from its source map. For a bundle of several files, pass the source file that exports the bus with `--entry`. Without the source, as in an image that only has the compiled code, nothing is checked, and `--strict` exits with `1`.

Reading the source takes about a second and 350 MB of memory for a small service, and a few seconds and up to 1 GB for one with over a thousand handlers. It's done in a process of its own once everything is provisioned, so if it fails or runs out of memory, there's a warning and the exit code is still `0`. With less than 450 MB of free memory, it isn't tried, except with `--strict`. To turn it off, pass `--no-sent-message-check`. With `--strict` or `--entry`, it's done before anything is provisioned.

It only warns when it's certain which message is sent, so **no warning doesn't mean that nothing is missing**. It can't see:

- a message whose type doesn't say which one it is, such as a parameter that's a union, a type parameter, `Message` or `any`
- code that the module doesn't lead to, such as an HTTP server that builds the bus and sends with it. List what that sends yourself.
- the code of installed packages, or of other packages in a monorepo that are imported from their build
- handlers that are only found when the service runs, such as by reading a folder
- which bus sends a message, when the code configures several, or calls a function that configures one more than once. Nothing is checked then, and `--strict` exits with `1`.
- what's sent by using a bus that an installed package exports directly, as in `auditBus.publish(…)`, since that bus lists its own messages. When that bus is passed on instead, such as to a handler's constructor, what's sent with it can still be warned about.

Importing the module runs its statements, and those of the modules it imports, so handlers that are registered there, such as by `bus.withHandler(handler)`, are found. Code that's only used in some environments counts, since it can still send the message.

### The JSON report

`--json` prints a report for CI checks and infrastructure tooling. There's no report when the command exits with anything but `0`: with `--strict --json`, stdout is empty on exit codes `1` and `3`, and the reason is on stderr. Fields are only ever added to the report, unless `formatVersion` changes:

```json
{
  "formatVersion": 1,
  "dryRun": true,
  "adapters": [
    {
      "adapter": "SqsTransport",
      "resources": [
        {
          "type": "sqs-queue",
          "name": "arn:aws:sqs:us-east-1:123456789012:reservations-service",
          "properties": {
            "queueName": "reservations-service",
            "VisibilityTimeout": "30"
          }
        }
      ],
      "runtimePermissions": {
        "format": "iam-policy",
        "document": { "Version": "2012-10-17", "Statement": [] }
      }
    }
  ]
}
```

- `adapters` has an entry for each transport or persistence that provisions anything, in the order they ran: the persistence first, then the transport.
- Each resource has a `type`, its `name` (an ARN for AWS resources) and, for some, the `properties` it's created with. The types are listed on each adapter's page.
- `unknownSentMessages` lists the messages the code [sends without the bus being told](#finding-unlisted-messages), each with its `name` and where it's `sentAt`. It's left out when that couldn't be checked.
- `runtimePermissions` is only included with `--permissions`. Its `format` says what `document` is: `iam-policy` (an IAM policy document), `rabbitmq-permissions` (the `configure`, `write` and `read` expressions for the vhost), `azure-rbac` (Azure role assignments, scoped within the Service Bus namespace), `gcp-iam` (a role for each topic and subscription, and for Google's own account), `sql` (a list of grant statements), `redis-acl` (the ACL rules of a user), `nats-permissions` (the `permissions` of a user in the server's configuration) or `mongodb-privileges` (the privileges of a role). The `ProvisionReport` type, exported by `@node-ts/bus-cli`, describes it.

## Checking resources at startup

`initialize()` creates nothing. It checks that what the bus receives through exists, such as its queues and subscriptions, and its tables and indexes, with read-only calls such as SQS's `GetQueueUrl` or Postgres' `to_regclass`, and throws `ResourcesNotProvisioned` naming each missing resource, so a service that was deployed before its infrastructure fails straight away rather than when the first message arrives. A send-only bus checks little or nothing on its transport, such as only the Postgres transport's tables. The topics or exchanges of messages a bus only sends aren't checked, [unless you ask for it](#checking-the-messages-a-bus-sends) or a [schedule](/guide/recurring-messages) sends them. Each adapter's page lists the permissions the check needs. They're included in the permissions `--permissions` prints.

If the service's credentials can't be given those permissions, turn the check off:

<<< @/snippets/provisioning.ts#skip-verification

The bus then trusts that everything exists. A message sent to a topic or exchange that doesn't exist still fails when it's sent.

### Checking the messages a bus sends

To have a service refuse to start when the topic or exchange of a message it sends is missing, turn that check on:

<<< @/snippets/provisioning.ts#verify-sent-messages

`initialize()` then checks the topic or exchange of every message the bus handles, lists with `withSentMessages()` or has a message type for, on a send-only bus too, and names each one that's missing. It's off by default, since a service may run today without a topic that it never sends to, and on SQS it needs the `sns:GetTopicAttributes` permission on each of those topics. Run `bus provision --permissions` with it on to get a policy that has it, and give the service that policy before you deploy the change. Services that [`create-bus-app`](/getting-started/create-app) creates have it on. The topic of a [schedule](/guide/recurring-messages)'s message is checked either way, since it's sure to be sent.

When the service isn't allowed to check a topic, it doesn't start either, and the error says that it was refused rather than that the topic is missing: `SqsTopicCheckRefused`, `RabbitMqResourceCheckRefused`, `AzureServiceBusTopicCheckRefused` or `GooglePubSubTopicCheckRefused`.

It can't check a message the bus wasn't told about, which is what [`bus provision --strict`](#finding-unlisted-messages) is for. Use both to find either mistake before a message is sent.

## Local development and tests

Configure the bus with `withAutoProvision()` to create everything when it initializes, as `bus provision` would. That's convenient against a local broker and database, and in integration tests, where the process has every permission:

<<< @/snippets/provisioning.ts#auto-provision

With it, the bus also creates what it finds it needs later, such as the topic of a message sent that it wasn't told about. Don't use it in production: the service would need permission to create and change its infrastructure.

## Schedulers and shared stores

A [scheduler](/guide/delayed-delivery#running-a-dedicated-scheduler), configured with `asScheduler()`, sends the scheduled messages of every service that shares its persistence, so it can publish any message. Its runtime permissions allow publishing to any topic or exchange: every SNS topic in the account and region, every exchange in the RabbitMQ vhost, or the whole Service Bus namespace. When the SQS transport's `resolveTopicName` adds a fixed prefix, such as an environment name, the grant is narrowed to the topics that start with it. The transport finds that prefix by calling `resolveTopicName` with made-up message names, so a resolver that throws for names it doesn't know gets the grant for every topic, with a warning. Narrow them further to your services' topics by hand if you need to.

Any other started bus also sends the due messages in its persistence, whichever bus stored them. When several services share a persistence, give each one permission to publish the others' scheduled messages too, or turn their sending off with `withDelayedDelivery({ dispatch: false })` and run a scheduler.

## Provisioning from code

`bus.provision()` is what the command calls. Use it in your own deploy scripts, or an infrastructure tool that runs Node:

<<< @/snippets/provisioning.ts#provision

Pass `{ dryRun: true }` to only work out the plan. It returns the same plans the JSON report is built from.

<a id="when-to-prune"></a><a id="removing-a-queue"></a><a id="pruning-from-code"></a>

## Pruning

Provisioning never removes anything. When a service stops handling a message, its queue still receives it until you prune: `bus prune` lists the subscriptions that the service no longer needs, and `bus prune --apply` removes them, once no instance of the old version is running. See [Pruning old queues and subscriptions](/guide/pruning).

## Custom adapters

A [custom transport](/transports/custom) or [persistence](/persistence/custom) implements the optional `provision()` method to create what it needs, and checks it exists in `initialize()` when `verifyResources` is set. A custom transport can also implement the optional `prune()`, which gets the same options as `provision()` with `apply` instead of `dryRun`, `only` when only approved resources may be removed, `keep` and `allowMissing`, and returns a `PruningPlan` of the subscriptions or bindings of its own queue that the bus no longer needs, with what it removed and what failed. The [conformance suites](/transports/custom#testing-with-the-conformance-suite) provision their buses with `bus.provision()`, then initialize them without provisioning.

## See also

- [Deploying](/guide/deploying), for when to provision in a deployment
- [Pruning old queues and subscriptions](/guide/pruning)
- [Amazon SQS](/transports/amazon-sqs#provisioning), [RabbitMQ](/transports/rabbitmq#provisioning), [Azure Service Bus](/transports/azure-service-bus#provisioning), [Google Cloud Pub/Sub](/transports/google-pubsub#provisioning), the [Postgres transport](/transports/postgres#provisioning), [Redis](/transports/redis#provisioning), [NATS](/transports/nats#provisioning), [Postgres](/persistence/postgres#provisioning), [MySQL and MariaDB](/persistence/mysql#provisioning) and [MongoDB](/persistence/mongodb#provisioning), for what each provisions and the permissions it needs
- [`BusInstance.provision`](/api/bus-core/classes/BusInstance#provision), [`ProvisioningPlan`](/api/bus-core/interfaces/ProvisioningPlan) and [`ResourcesNotProvisioned`](/api/bus-core/classes/ResourcesNotProvisioned) in the API reference
