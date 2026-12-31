---
title: Writing a workflow
description: Declare a workflow (saga) and its state, start it when a message arrives, complete it, and register it with the bus.
---

# Writing a workflow

A workflow is a class for its state, and a handler for each message that moves it on. This page declares both, starts and completes the workflow, and registers it with the bus. Each time it's started, a new instance of its state is created. Every step receives the state, and changes it by returning the fields to update.

## Declaring the state

The state is a class that extends `WorkflowState`. Give it a `static readonly NAME` and a `readonly $name` that's unique among all your workflow states, since the persistence stores each workflow's state under it. The class is constructed with no arguments, and its fields are set as the workflow runs. So declare them with a `!`, or `strict` reports that they have no initializer. The `$name` must be a field too: a getter compiles, but isn't saved with the state, so the bus throws `WorkflowStateNameNotField`.

<<< @/snippets/workflows/fulfilment-workflow-state.ts

Every workflow needs a state class of its own. Two that share one, or whose states have the same `$name`, would find and change each other's instances, so the bus throws `WorkflowNameAlreadyRegistered`, naming both: from `withWorkflow()` if both are declared with `defineWorkflow`, and otherwise from `provision()` or `initialize()`. To give several states the same fields, declare the fields in an abstract class that each state extends.

## Declaring the workflow

With functions, `defineWorkflow(State)` returns a workflow that `startedBy` and `when` add handlers to. As a class, extend `Workflow` and map messages to its methods by name in `configureWorkflow`.

::: code-group

<<< @/snippets/workflows/creating.ts#function [Functions]

<<< @/snippets/workflows/creating.ts#class [Class]

:::

A function workflow reaches its dependencies through closures and needs no container. A class workflow is constructed with no arguments, or resolved from a [container](/guide/dependency-injection) when the bus has one, for each message it handles. [Class workflows](#class-workflows) has the rules for those.

## Starting it

One or more types of message start a workflow. When one arrives, a new instance of the state is created, and the message is passed to its `startedBy` handler, which returns the initial state:

::: code-group

<<< @/snippets/workflows/starting.ts#function [Functions]

<<< @/snippets/workflows/starting.ts#class [Class]

:::

Here, each `ItemPurchased` event starts a new fulfilment workflow, which sends `ShipItem` and saves the item and customer in its state. A command sent through the context carries the new workflow's id, so its replies [come back to it](/guide/workflows/handling).

A function handler is called with the message, the state and a `WorkflowContext`. A class handler is called with the message, the state, the message attributes and a `HandlerContext`, and can declare fewer parameters. In a `startedBy` handler the state is new, with only its `$` fields set.

A handler that returns nothing starts the workflow with that empty state. To not start one at all for some messages, [discard](/guide/workflows/state#discarding-state) it.

This starts an instance for each message, so two messages for one order start two. To have only one, give the workflow a key.

## One instance for each key

A workflow usually follows one thing: an order, a customer, a document. Give `startedBy` a mapping, and there's only ever one instance for each value of a field of the state, its key. The database keeps the key unique, however many messages arrive at once and however many instances of the service handle them.

<<< @/snippets/workflows/starting-by-key.ts#ignore

- `lookup` gets the key from the message, and `mapsTo` is the field of the state that holds it. A new instance's state has the key before the handler runs.
- `ifRunning` says what a message does when its key has a running instance. There's no default, since either choice is a silent mistake in the wrong place: `continue` can charge a customer twice for a copy of a message, and `ignore` can lose a message that the workflow waits for.

| `ifRunning`  | What happens                                     | Use it when                                                      |
| ------------ | ------------------------------------------------ | ---------------------------------------------------------------- |
| `'ignore'`   | The message is deleted, and no handler runs      | Only the first message counts, and others for the key are copies |
| `'continue'` | The handler runs, with the state of the instance | Several messages can start it, and any of them may come first    |

Every `startedBy` of a workflow needs a mapping if one has it, with the same `mapsTo` and `ifRunning`. Otherwise `initialize()` throws `WorkflowKeyMisconfigured`.

Run [`bus provision`](/guide/provisioning) before you start a version that gives a workflow a key, since the persistence needs an index or a table for it. Without it, `initialize()` throws `ResourcesNotProvisioned`. See [Postgres](/persistence/postgres#workflow-keys), [MySQL and MariaDB](/persistence/mysql#workflow-keys) and [MongoDB](/persistence/mongodb#workflow-keys) for what it adds to a workflow that's already in use.

### When messages arrive in any order

An order ships once it's placed and paid for, and either message can come first. Both start the workflow, and the second continues the instance that the first one started:

::: code-group

<<< @/snippets/workflows/starting-by-key.ts#function [Functions]

<<< @/snippets/workflows/starting-by-key.ts#class [Class]

<<< @/snippets/workflows/shipment-state.ts [State]

:::

With `continue`, the state may be a new instance's or a running one's, so every field but the key may be missing. In a class, type the parameter as `StartingWorkflowState<State, Key>`. Declare the fields that a start may lack as optional in the state too, since a `when` handler gets the state as it's declared. `$version` is 0 only when the instance is new.

A message that starts the workflow finds its running instance by itself, so don't handle it with `when` as well.

Register the workflow on a bus with [`withOutbox()`](/guide/outbox):

<<< @/snippets/workflows/starting-by-key.ts#register

::: warning Use the outbox
Without `withOutbox()`, there's still one instance for each key, but the state is saved before the messages that the handler sent. If the broker then refuses one, or the process stops or loses the database in between, the message is retried and finds the instance: with `ignore`, what it sent is lost. If you can't use the outbox, use `continue`, send the messages again when the instance is running, and have their handlers skip copies.
:::

### While another message holds the key

With the outbox, a start holds its key until all handlers of its message have finished, since they share a transaction. Other messages that start the same key can't know yet whether there'll be an instance. Each waits for up to a second, and is then put back and handled again 2 to 5 seconds later, until the first has finished. That alone never dead-letters a message, however long it takes, and messages for other keys carry on.

- **Each try runs the message's other handlers again**, and takes a worker and a connection for up to a second. If hundreds of messages for one key arrive while a handler takes long, other messages slow down too. Keep handlers of a starting message short, and leave slow work to the handler of a message they send.
- **On RabbitMQ, Redis and Postgres it doesn't count as a failed attempt.** On the other transports it does, so the message has fewer attempts left for a real failure. SQS also counts for itself, and moves a message to the dead letter queue after its [`maxReceiveCount`](/transports/amazon-sqs#configuration), 15 by default. With the default retries that takes over 41 minutes. If yours are quicker, raise it so that they last longer than your slowest handler.
- **If another handler of the message fails too, that only counts once the key is free**, even if its error is [unrecoverable](/guide/recoverability). On Postgres and MongoDB, a start that's refused fails the other handlers' queries as well, so the bus can't tell which failures are real. The log has them each time.
- **To see how long a message has waited**, look at `queueTimeMs` in its `set-aside` [wide events](/guide/wide-events#what-an-event-holds), and count those with its `messageId`. `attempt` doesn't go up.
- **If a process hangs, its key is held until the database ends its transaction.** MongoDB does that after a minute. Postgres only does it if you set `idle_in_transaction_session_timeout`, and MySQL and MariaDB after their `wait_timeout`, which is 8 hours by default. Whichever you set has to be longer than your slowest handler.

### After it completes

A completed instance keeps its key, so a late copy of `OrderPlaced` doesn't start the order again. The message is ignored, and the bus logs it at `info`. Deleting the instance from the database frees the key.

To start another instance instead, such as when each customer has one running at a time, add `ifCompleted: 'startNew'` to the mapping. The new one takes the key, and the completed one stays as it was.

- **A failed process you want to retry under the same key** needs `startNew`, or should stay running until it has succeeded.
- **`startNew` doesn't fit messages that arrive in any order.** In the second round, a message that comes early only finds the completed instance. Use a key that's new each round, such as the order rather than the customer.
- **If you blank the key's field in a completed row**, such as to remove personal data, the row still holds the key, but isn't found, so each new start fails until it's dead-lettered. Delete the row, or clear its key too, in the `workflow_key` column of [Postgres](/persistence/postgres#workflow-keys), the `bus_instance_keys` table of [MySQL](/persistence/mysql#workflow-keys), or the `key` field of [MongoDB](/persistence/mongodb#workflow-keys).

### What can be a key

A key is text of 1 to 512 characters, a finite number, a bigint, a boolean or a `Date`. Its type and case count: `5` and `'5'` are different keys, and so are `'a'` and `'A'`.

A message with anything else, such as no value at all, is dead-lettered at once with `WorkflowKeyInvalid`, rather than lost. Its other handlers are dropped with it, so [replay it](/guide/dead-letters) once the `lookup` is fixed. A handler can't change the key: returning another value for the field dead-letters the message with `WorkflowKeyChanged`.

The bus never logs a key, or puts it in an error.

### What it doesn't do

- **It doesn't stop a handler from running twice.** Copies that arrive together may each run it, even with `ignore`, and all but one then fail to save and are retried. Only one's state and messages are kept, but anything else the handler did, such as calling an API, happened more than once. Leave that to the handler of a message that it sends.
- **It isn't quick for a busy key.** With `continue`, many messages at once for one key conflict, and are retried one after another.
- **It only covers instances started with a key.** One saved before the workflow had a key is found by its field, and continues. But while old and new versions of the service run side by side, an old one can still start a second instance. If an instance was saved without a value for the field, and a handler sets it later, the bus doesn't check whether another has that key.
- **It doesn't follow a field that's renamed.** With another `mapsTo`, or another `$name` for the state, instances that are running aren't found, and a message starts a second one. Let them complete first, or change their rows with the service stopped.
- **It doesn't tell services apart.** A key is unique for a state's `$name` in its Postgres schema, or its MySQL or MongoDB database. If two services share both, an order that's sent to each only starts in one of them, and the other ignores it or continues that instance. Nothing can warn you of that, so give each service a schema or database of its own, or each state a `$name` of its own, such as `billing/order`. Without keys, they'd already find each other's instances with `when`.

::: tip Sharing a mapping
A mapping that's annotated as `MessageWorkflowMapping` can't be passed to `startedBy`, since that type lets `lookup` return `undefined`. Keep it in a `const` without an annotation, as `byOrderId` is above, and add `ifRunning` where it's used.
:::

## Completing it

Mark a workflow that has finished its work as complete, after which it handles no more messages. Return `ctx.complete()` from a function, or `this.completeWorkflow()` from a class. Either can be given final changes to the state, which are saved with it:

::: code-group

<<< @/snippets/workflows/completing.ts#function [Functions]

<<< @/snippets/workflows/completing.ts#class [Class]

:::

The completed state stays in the persistence, with its `$status` set to `complete`, but isn't found by later messages. A message for it that arrives later, such as a [timeout](/guide/workflows/timeouts) or a late reply, is ignored, and the bus logs it at `debug`.

## Registering the workflow

Register the workflow with `withWorkflow()`. If its state or messages have fields that JSON can't restore, such as a `Date`, the bus needs [message types](/guide/serializers#when-you-need-message-types), so call `withMessageTypes()` first. Generate them from the file that declares the state too: `initialize()` checks that every workflow state has an entry.

<<< @/snippets/workflows/creating.ts#register

Without `withPersistence()`, workflow state is kept in memory, which is only suitable for development. See [Persistence](/persistence) for durable options.

## Class workflows

Without a container, `build()` throws `ContainerNotRegistered` for a class workflow whose constructor takes arguments.

The bus calls `configureWorkflow` once when it provisions or initializes, on an instance created from the class' prototype without running its constructor, so it can't use the workflow's fields or dependencies; use those in the handler methods. Declare it as a method, not as a property holding an arrow function, and pass the mapper the message, handler name and lookup directly rather than from a field. If it throws, or passes the mapper an undefined value, `provision()` or `initialize()` throws `WorkflowConfigurationFailed`, naming the workflow.

Type a class workflow's mapper with the class itself, as `WorkflowMapper<FulfilmentWorkflowState, FulfilmentWorkflow>`. The compiler then checks every handler name against the method it names:

- The name must be a public method of the workflow, other than `configureWorkflow`. A misspelt name lists the workflow's methods: `'"shipItm"' is not assignable to '"shipItem" | "emailReceipt"'`.
- The method must accept the message it's mapped to, and the state, attributes and `HandlerContext` it's called with. It can declare fewer parameters, and typed attributes such as `MessageAttributes<{ tenantId: string }>`.
- It must return changes to the state, or nothing, with no fields that aren't in the state at any depth. The compiler reports them at the `startedBy` or `when` call, in the type the name isn't assignable to, such as `"shipItem" & { 'Fields that are not in the workflow state': "itmId" }`.

Name the class in the mapper's type. `WorkflowMapper<FulfilmentWorkflowState, this>` accepts no handler name, since `this` could be any subclass, and neither does a mapper typed with `any` or another workflow class. A generic workflow, such as `class FulfilmentWorkflow<TState extends FulfilmentWorkflowState>`, types its mapper with a concrete state, as `WorkflowMapper<FulfilmentWorkflowState, FulfilmentWorkflow<FulfilmentWorkflowState>>`.

## See also

- [Finding a message's workflow](/guide/workflows/handling), for the messages that follow
- [Workflow state](/guide/workflows/state)
- [A complete workflow](/guide/workflows/example), with everything in one place
- [`defineWorkflow`](/api/bus-core/functions/defineWorkflow) and [`Workflow`](/api/bus-core/classes/Workflow) in the API reference
