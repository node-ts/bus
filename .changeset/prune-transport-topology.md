---
'@node-ts/bus-core': minor
'@node-ts/bus-cli': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': minor
---

Add `bus prune`, which finds the subscriptions and bindings of a service's own queue to the topics or exchanges of messages it no longer handles, and with `--apply`, removes them (#283).

- `@node-ts/bus-cli`: `bus prune <module> [--export <name>] [--apply] [--allow-empty] [--allow-custom-handlers] [--keep <name>] [--allow-missing] [--check] [--json]` loads the bus like `bus provision`. It only reports unless given `--apply`, prints what it finds before removing it, removes only what it printed, and exits with `3` under `--check` when something would be removed. If anything can't be removed, it reports what was removed and what failed, then exits with `1`. The JSON report is the exported `PruneReport` (`formatVersion: 1`). Run it after a rollout; to roll back, run `bus provision` with the old version.
- `@node-ts/bus-core`: `bus.prune({ apply, only, keep, allowEmpty, allowCustomHandlersWithoutTopic, allowMissing })` calls the new optional `Transport.prune(options)`, which takes `TransportPruneOptions` and returns a `PruningPlan` (`{ adapter, resources, removed, failed, notFound }`). `only` limits removal to an approved list, and `keep` names topics or exchanges to leave, since a subscription or binding made by hand with default settings can't be told apart from the bus' own. It throws `PruneResourcesMissing`, removing nothing, when the queue isn't subscribed or bound to everything in `keep` or, unless `allowMissing` is set, everything the bus handles, so run it with the service's version and exact environment. It throws `PruneRefused` for a send-only bus or a scheduler, a bus that handles no message unless `allowEmpty` is set, and a bus with a custom handler that has no `topicIdentifier` unless `allowCustomHandlersWithoutTopic` is set, and `PruneIncomplete`, with what was removed and what failed, when anything couldn't be removed.
- `@node-ts/bus-sqs`: `SqsTransport.prune()` lists the queue's subscriptions with `ListSubscriptions` and unsubscribes those to topics the bus no longer handles, leaving any with raw message delivery, a filter policy, a redrive policy or a subscription role, or to a topic outside the accounts and regions of the bus' own topics. It needs `sns:ListSubscriptions` on `*`, `sns:GetSubscriptionAttributes`, `sns:Unsubscribe` and, for topics in other accounts, `sns:ListSubscriptionsByTopic`.
- `@node-ts/bus-rabbitmq`: `RabbitMqTransport.prune()` lists the queue's bindings through the management API at the new `managementUrl` option and unbinds those from fanout exchanges the bus no longer handles. It needs a user with the management tag and access to the vhost, plus `write` on the queue and `read` on the exchanges.

Nothing ever deletes a topic, exchange or queue, or touches another service's queue.
