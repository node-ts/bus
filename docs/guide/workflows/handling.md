---
title: "Finding a message's workflow"
description: Handle the messages that drive a running workflow, and find the workflow instance each one is for.
---

# Finding a message's workflow

Once a workflow has [started](/guide/workflows/creating-a-workflow#starting-it), it usually waits for another message before taking the next step of its process. This page covers handling those messages with `when`, and the ways to find which instance of the workflow a message is for.

## Default mapping

When a workflow starts, it's given a `$workflowId` that's saved in its state and never changes. Every message sent or published from a workflow handler carries it in its [sticky attributes](/guide/message-attributes#sticky-attributes), so it also passes on to the messages sent while handling those. A `when` handler with no mapping finds the workflow instance by that id.

::: code-group

<<< @/snippets/workflows/handling.ts#default-mapping [Functions]

<<< @/snippets/workflows/handling.ts#class-default-mapping [Class]

:::

What happens is:

1. An `ItemPurchased` event starts a new workflow, with a new `$workflowId` in its state.
2. The start handler sends `ShipItem`, with the `$workflowId` in its sticky attributes.
3. The `ShipItem` handler, maybe in another service, ships the item and publishes `ItemShipped`. That event gets the sticky attributes of the command, including the `$workflowId`.
4. `ItemShipped` arrives, and its `$workflowId` finds the workflow's state.
5. The `ItemShipped` handler of that workflow instance runs.

The default mapping suits messages that are replies to commands the workflow sent. [Request and reply](/guide/workflows/request-reply) shows it with a request to another service.

## Mapping by message fields

A message can also be mapped to a workflow instance by matching one of its fields to a field of the state. Give `when` a `lookup` that gets the value from the message, and the state field it `mapsTo`:

::: code-group

<<< @/snippets/workflows/handling.ts#message-mapping [Functions]

<<< @/snippets/workflows/handling.ts#class-message-mapping [Class]

:::

When `ItemShipped` arrives, `lookup` gets its `itemId`, and the bus finds the running workflows whose state has the same `itemId`. `mapsTo` must be a field of the state, and `lookup` must return a value of the type that field has, which the compiler checks.

`lookup` must return a string, number, bigint, boolean or Date, and the state's field must have the same value and type: the number `5` doesn't find `'5'`. If a message has something else there, such as an array or an object, it finds no workflow. The bus logs a warning and ignores the message for that workflow, since retrying it can't help. It does the same for a message with no value (`undefined`, `null` or an empty string).

Mapping by fields suits messages that the workflow didn't cause, which don't carry its id.

## Messages that arrive early

Messages can arrive in another order than they were sent in. By default, a message that finds no instance is deleted, and the bus logs a warning. If one can arrive before the message that starts the workflow, there are two ways to keep it:

- **Let it start the workflow too**, with a mapping and [`ifRunning: 'continue'`](/guide/workflows/creating-a-workflow#when-messages-arrive-in-any-order). Nothing waits, so prefer this when the message says enough to start with.
- **Retry it until the instance is there**, with `ifNotFound: 'retry'`:

<<< @/snippets/workflows/starting-by-key.ts#early

With `retry`, the message fails with `WorkflowInstanceNotFound`, and the [recoverability policy](/guide/recoverability) retries it, by default for about 41 minutes, and then dead-letters it. Know this before you use it:

- **The message's other handlers wait too.** They run again on each try, and what they save and send isn't kept until the instance is found. If other handlers need the message, let it start the workflow instead.
- **A message for a completed instance is still ignored**, but only while the instance is in the database. If you delete completed instances, their late messages are retried and dead-lettered.
- A message with no value to look up is ignored, as retrying can't help. So is one whose value [can never be a key](/guide/workflows/creating-a-workflow#what-can-be-a-key), if the workflow is started by that field.

## Mapping by message attributes

`lookup` also gets the message's attributes, so a workflow can be found by an attribute instead:

<<< @/snippets/workflows/handling.ts#attribute-mapping

## Typing message attributes

A function workflow handler reads the message's attributes from `ctx.attributes`. To type them, annotate the context:

<<< @/snippets/workflows/handling.ts#typed-attributes

A class workflow handler gets the attributes as its third parameter, and types them the same way as a [handler](/guide/message-attributes#attributes).

## See also

- [Workflow state](/guide/workflows/state)
- [Sticky attributes](/guide/message-attributes#sticky-attributes)
