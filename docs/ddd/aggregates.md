---
title: Aggregates and domain events
titleTemplate: ':title in TypeScript | @node-ts/ddd'
description: How to write a DDD aggregate in TypeScript. It checks its own rules, records domain events, and imports nothing from your database or message bus.
---

# Aggregates and domain events

An aggregate is data that changes together, with the rules that protect it. Other code only changes it through one object, its **aggregate root**. This page writes one, the order that the rest of the guide uses. Its rules are:

- an order has at least one line, and quantities are whole numbers of at least 1,
- an order that's paid for can't be cancelled, and
- if the money arrives after the order was cancelled, the customer gets it back.

## The state and the events

First, what an order consists of, and what can happen to it:

<<< @/snippets/ddd/order.ts#state

<<< @/snippets/ddd/order.ts#events

- **The state is plain data**, with an `id` that never changes. Whatever your database gives back has to fit it.
- **Events are named in the past tense**, since they've happened. Their `type` tells them apart.
- **`DomainEvent()` makes a class from the `type` and the fields**, so that you write each once. Give each event a `type` of its own. An event is made with `new OrderCancelled({ reason })`, and has a `reason` to read. Any class or plain object with a literal `type` works just as well.

## The aggregate

It has a method for each thing the business does with an order. The method checks the rules, then calls `record()` with what happened and what that changes:

<<< @/snippets/ddd/order.ts#aggregate

**`record()` takes only the fields that change**, and keeps the others. The compiler checks them:

- A field that's an object or an array, such as `lines`, is replaced as a whole.
- `undefined` removes an optional field, such as `note`. Other fields can't be `undefined`.
- The `id` can't change.
- To change a field only sometimes, write `by: by ?? this.state.by`. A spread such as `...(by ? { by } : {})` only compiles for an optional field.
- If your state is a union type, such as `Unpaid | Paid`, a change from one to the other needs all the fields of the new one, and `undefined` for those it doesn't have.

The state that was loaded stays as it is: each change makes a new one.

`record()` is protected, so these methods are the only way to change an order. A new order comes from `Order.place()`. Outside the class, `new Order(state)` is only for one that was saved before.

**`cancel()` ignores an order that's already cancelled.** People click twice and messages can arrive twice, so a repeated request should do nothing rather than fail.

**Nothing here knows of a database or a message.** The base class only holds the state and the events, and you can do [without it](/ddd/functions).

## When the answer is no

A customer who cancels too late is ordinary business, and not a failure. So **a refusal is something that happened too**: `cancel()` records `CancellationRefused`, and leaves the order as it is. The caller sees it in the events that `change()` returns, and [tells the customer](/ddd/repositories#answer-a-refusal) that the order goes ahead.

On the bus, that matters more. An error would have the message [tried again](/guide/recoverability), although a paid order stays paid, and then end up in the dead letter queue. An event is published, and the service that emails the customer hears of it.

**Throw an error when the request itself makes no sense**, as `place()` does for an order without lines:

- In a route, someone is waiting, and can [correct it](/ddd/repositories#add-one).
- In a message of the bus, it can only come from a bug. The dead letter queue is the right place for that. To have it go there at once, list the error as [`unrecoverable`](/guide/recoverability#the-default-policy).

## How large to make one

An aggregate is loaded, checked and saved as a whole. So put in it what a rule needs to see at once, and nothing else:

- The lines are part of the order, since its total depends on them.
- The customer isn't. An order has the customer's id. With all of a customer's orders in one aggregate, two of them couldn't change at the same time.

If two things may never disagree, not even for a moment, they belong in one aggregate. If a moment is fine, make them two. On the bus, [one follows the other](/ddd/workflows).

## Checking single values

`place()` checks the quantities itself, since nothing else needs that rule. If several aggregates share a rule about one value, give the value a class. DDD calls it a **value object**:

<<< @/snippets/ddd/value-objects.ts#email-address

A method that takes an `EmailAddress` knows that it was checked. In the state, keep its `value`, since the state is plain data.

## See also

- [Saving an aggregate](/ddd/repositories)
- [Testing](/ddd/testing#an-aggregate), without a database
- [`Aggregate`](/api/ddd/classes/Aggregate) in the API reference
