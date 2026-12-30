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
