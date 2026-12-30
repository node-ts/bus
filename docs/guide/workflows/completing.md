---
title: Completing
description: Mark a workflow as complete so it handles no more messages.
---

# Completing

A workflow that has finished its work should be marked as complete, after which no more messages are dispatched to it. This page shows how.

Return `ctx.complete()` from a function workflow handler, or `this.completeWorkflow()` from a class workflow handler. Either can be given final changes to the state, which are saved with it.

::: code-group

<<< @/snippets/workflows/completing.ts#function [Functions]

<<< @/snippets/workflows/completing.ts#class [Class]

:::

The completed state stays in the persistence, with its `$status` set to `complete`, but isn't found by later messages. A message for it that arrives later, such as a [timeout](/guide/workflows/timeouts) or a late reply, is ignored, and the bus logs it at `debug`.

## See also

- [A complete workflow](/guide/workflows/example), a complete workflow
- [Workflow state](/guide/workflows/state)
