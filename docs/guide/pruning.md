---
title: Pruning old queues and subscriptions
description: Remove the subscriptions and bindings of messages a service no longer handles with bus prune, and delete the queue of a service that's retired or renamed.
---

# Pruning old queues and subscriptions

When a service stops handling a message, its queue stays subscribed to that message's topic, or bound to its exchange. [Provisioning](/guide/provisioning) only ever adds. So the queue still receives the message, which the bus [retries and then dead-letters](/guide/recoverability#leftover-subscriptions). `bus prune` finds those subscriptions, and removes them with `--apply`:

```sh
npx bus prune dist/bus-configuration.js --export busConfiguration
npx bus prune dist/bus-configuration.js --export busConfiguration --apply
```

The first only lists them, so it's safe to run at any time:

```txt
Found 1 resource the bus in dist/bus-configuration.js no longer needs. Nothing was removed: run again with --apply to remove them.

SqsTransport (1 resource)
  sns-subscription  arn:aws:sns:us-east-1:123456789012:reservations-cancel-room -> arn:aws:sqs:us-east-1:123456789012:reservations-service
```

It works on [Amazon SQS](/transports/amazon-sqs#pruning) and [RabbitMQ](/transports/rabbitmq#pruning), whose pages list the permissions it needs on top of provisioning's. The other transports don't implement it yet, so it says there's nothing to prune.

## When to prune

**Prune after the new version has rolled out to every instance**, never before it starts. Until then, instances of the old version still handle the message and need its subscription. In a deployment pipeline:

1. Run `bus provision` with the new version, before it starts.
2. Roll out the new version.
3. Run `bus prune --apply` with the new version, once no instance of the old one is running.

::: warning Never prune with an outdated build
A re-run of an old pipeline, or a stale checkout, removes the subscriptions that a newer version added, and the running service stops receiving those messages. Nothing can detect it, since everything the older version needs still exists.
:::

Take care in these cases:

- **A message's topic or exchange was renamed.** Every service that publishes the message must use the new name before you prune the services that handle it. Until then the old one still carries messages.
- **A [custom handler](/guide/messages/system-messages)'s topic moved**, such as to a partner's AWS account. Run `bus provision` with the new `topicIdentifier` first. If the other account doesn't let you list the topic's subscriptions, `bus prune` can't tell that the new one is missing. It logs a warning and removes the old one, so the handler receives nothing until you provision.
- **Two configurations share one queue.** Each only knows what it handles itself, so each would remove the other's subscriptions. Don't prune either, unless `--keep` names what the other needs.

To roll back after pruning, run `bus provision` with the old version before starting it, which subscribes its queue again. Messages published in between aren't delivered to it.

## What it removes

It loads the bus as [`bus provision`](/guide/provisioning#running-bus-provision) does, without initializing or starting it, and works out what the bus handles from its handlers, workflows and custom handlers. Any other subscription or binding of the service's own queue is one to remove, those of removed custom handlers included.

It never:

- touches another service's queue, even one subscribed to the same topic or bound to the same exchange.
- removes what's set up differently from what the bus makes, such as an SNS subscription with raw message delivery or a filter policy, or to a topic outside the accounts and regions of the bus' own topics, or a RabbitMQ binding with a routing key or from a topic exchange.
- deletes a topic, exchange or queue, since other services may still send to them. See [Removing a queue](#removing-a-queue).

With `--apply` it prints what it found, then removes only that. Anything found after that is left for the next run. It tries each one even when another fails, then reports what was removed and what wasn't.

### Subscriptions made by hand

A plain subscription or binding that you made yourself can't be told apart from the bus' own, so it **is** removed when the bus doesn't handle its topic or exchange. Name each one to keep, by the topic's name or ARN, or the exchange's name:

```sh
npx bus prune dist/bus-configuration.js --export busConfiguration --keep partner-events --keep audit-events
```

## When it refuses

These are signs of a mistake that would cut a service off, so `bus prune` removes nothing and fails:

| What it found                                                                               | Why it's refused                                                                                                                                  | What to do                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A subscription that the bus needs is missing, or can't be checked (`PruneResourcesMissing`) | The configuration is more often that of another environment, or was never provisioned. The live subscriptions would then look like ones to remove | Run it with exactly the environment that the service runs with, such as the variables that `resolveTopicName` reads, or run `bus provision` first. `--allow-missing` prunes anyway                        |
| A name given with `--keep` isn't subscribed or bound (`PruneResourcesMissing`)              | It's more often mistyped                                                                                                                          | Correct it. `--allow-missing` doesn't skip this check                                                                                                                                                     |
| The bus handles no message through a topic or exchange                                      | It's more often a module whose handlers weren't registered than a service that stopped handling everything                                        | `--allow-empty`, if it really handles nothing                                                                                                                                                             |
| A [custom handler](/guide/messages/system-messages) has no `topicIdentifier`                | Its messages may arrive through a subscription made by hand, which would be removed                                                               | Give the handler that topic or exchange as its `topicIdentifier`. If its messages are sent straight to the queue, such as S3 event notifications, there's nothing to keep: pass `--allow-custom-handlers` |
| A send-only bus or a scheduler                                                              | It has no queue of its own                                                                                                                        | Nothing                                                                                                                                                                                                   |

## Options

| Option                    | Description                                                                                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--export <name>`         | The export to use. `default` by default.                                                                                                                                                                               |
| `--apply`                 | Removes what's found, after printing it. Without it, nothing is removed.                                                                                                                                               |
| `--keep <name>`           | Keeps the subscription or binding of a topic (its name or ARN) or exchange the bus doesn't handle, such as one made by hand. Repeat it for each one.                                                                   |
| `--allow-missing`         | Prunes even though a subscription or binding the bus needs is missing or can't be checked. One given with `--keep` must still be there.                                                                                |
| `--allow-empty`           | Prunes a bus that handles no message, which removes every subscription or binding of its queue.                                                                                                                        |
| `--allow-custom-handlers` | Prunes a bus with a custom handler that has no `topicIdentifier`, whose messages are sent straight to the queue.                                                                                                       |
| `--check`                 | Removes nothing, and exits with `3` if anything would be removed, so CI can flag what a deploy left behind. If the transport can't prune, it prints a warning to stderr and exits with `0`, since nothing was checked. |
| `--json`                  | Prints a JSON report instead. With `--apply`, what's about to be removed is printed to stderr first, not to stdout.                                                                                                    |

The exit code is `0` on success, `1` if the module can't be loaded, pruning is refused or fails, or anything couldn't be removed, `2` for invalid options, and `3` with `--check` when something would be removed.

### The JSON report

`--json` prints a report described by the `PruneReport` type, exported by `@node-ts/bus-cli`. Fields are only ever added to it, unless `formatVersion` changes:

```json
{
  "formatVersion": 1,
  "applied": false,
  "adapters": [
    {
      "adapter": "SqsTransport",
      "resources": [
        {
          "type": "sns-subscription",
          "name": "arn:aws:sns:us-east-1:123456789012:reservations-cancel-room -> arn:aws:sqs:us-east-1:123456789012:reservations-service",
          "properties": {
            "topicArn": "arn:aws:sns:us-east-1:123456789012:reservations-cancel-room",
            "protocol": "sqs",
            "endpoint": "arn:aws:sqs:us-east-1:123456789012:reservations-service",
            "subscriptionArn": "arn:aws:sns:us-east-1:123456789012:reservations-cancel-room:6b0e71bd-7e97-4d97-80ce-4a0994e55286"
          }
        }
      ],
      "removed": [],
      "failed": [],
      "notFound": []
    }
  ]
}
```

- `applied` is whether it ran with `--apply`.
- `resources` is what it found. With `--apply`, that's what it printed and still found.
- `removed` is what it removed.
- `failed` is what it couldn't remove, each as `{ resource, error }` with the error's message.
- `notFound` is what it printed, but no longer found when it came to remove it.

When anything failed, the report is still printed, then the error, and the command exits with `1`. What was removed stays removed: fix the cause and prune again.

## Removing a queue

Pruning never deletes a queue. When you retire a service or rename its queue, wait until the old queue is empty, then delete it with the broker's own tools.

**On Amazon SQS**, delete the service queue and its dead letter queue. SNS keeps a deleted queue's subscriptions, so remove each one whose endpoint is the queue's ARN:

```sh
aws sqs delete-queue --queue-url <url>
aws sns list-subscriptions --query 'Subscriptions[?Endpoint==`<queue arn>`].SubscriptionArn'
aws sns unsubscribe --subscription-arn <subscription arn>
```

**On RabbitMQ**, delete the service queue, its `<queue>-retry-<n>ms` retry queues, and the `<queue>-retry` queue if version 1.x made one. That removes their bindings too. Then delete the `<queue>` and `<queue>-retry` exchanges:

```sh
rabbitmqctl delete_queue <queue>
rabbitmqadmin delete exchange --name <queue>
```

The `rabbitmqadmin` that comes with RabbitMQ 3.13 takes `name=<queue>` instead of `--name <queue>`. Delete the dead letter queue too, if no other service shares it.

## Pruning from code

`bus.prune()` is what the command calls. It only reports, unless you pass `{ apply: true }`:

<<< @/snippets/provisioning.ts#prune

| Option                            | On the command line                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `apply`                           | `--apply`                                                                                 |
| `only`                            | What an earlier `prune()` found. Only that is removed, as the command does after printing |
| `keep`                            | `--keep`                                                                                  |
| `allowMissing`                    | `--allow-missing`                                                                         |
| `allowEmpty`                      | `--allow-empty`                                                                           |
| `allowCustomHandlersWithoutTopic` | `--allow-custom-handlers`                                                                 |

It returns a `PruningPlan` for each transport that prunes, with the same `resources`, `removed`, `failed` and `notFound` as the JSON report. It throws:

- `PruneRefused` for a bus that the command refuses.
- `PruneResourcesMissing` when a subscription or binding that the bus needs, or one in `keep`, is missing.
- `PruneIncomplete` when anything couldn't be removed. Its `plans` say what was, and what failed.

## See also

- [Deploying](/guide/deploying), for where this fits in a deployment
- [Leftover subscriptions](/guide/recoverability#leftover-subscriptions), for finding them on every broker
- [`BusInstance.prune`](/api/bus-core/classes/BusInstance#prune), [`PruningPlan`](/api/bus-core/interfaces/PruningPlan), [`PruneRefused`](/api/bus-core/classes/PruneRefused), [`PruneResourcesMissing`](/api/bus-core/classes/PruneResourcesMissing) and [`PruneIncomplete`](/api/bus-core/classes/PruneIncomplete) in the API reference
