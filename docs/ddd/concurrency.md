---
title: Concurrent changes and duplicates
titleTemplate: 'Optimistic concurrency for DDD aggregates in TypeScript | @node-ts/ddd'
description: What happens when two messages change one DDD aggregate at once, or one arrives twice. Optimistic concurrency, retries and idempotent aggregates in TypeScript.
---

# Concurrent changes and duplicates

A service handles many messages at once, and brokers can deliver one twice. This page says what the library does about both, and what's left to you.

## Two changes at once

`PaymentReceived` and `CancelOrder` arrive together. Both load an order that waits for its payment, and each change is allowed on its own. If both were saved, the second would overwrite the first: a paid order would be cancelled.

So each saved order has a `version`, which goes up by one. An order is only saved if its version is still the one that was loaded. This is called **optimistic concurrency**. The second change fails with `AggregateChangedConcurrently`, and:

- **In a handler**, the message is tried again. It then loads the order as it is by now, so the order's own rules decide: a paid order [refuses](/ddd/aggregates#when-the-answer-is-no) to be cancelled.
- **In a route**, nothing tries again. Run `bus.transaction()` once more, or answer with status 409.

Two `change()` calls for one order in the same transaction are no problem. They run one after the other, and the second sees what the first saved.

If many messages change one aggregate all the time, most of them fail and are tried again. One that has failed 10 times is [dead-lettered](/guide/recoverability#the-default-policy), unless you set another limit. That's a sign that the aggregate is [too large](/ddd/aggregates#how-large-to-make-one). If it isn't, [lock the row](/ddd/stores#the-rules-for-a-store) as you load it.

## The same message twice

The bus' [inbox](/guide/outbox#the-inbox) skips a message that this service has already handled. It knows it by its `messageId`, for 7 days.

It can't recognise two messages that say the same, such as when a payment service publishes `PaymentReceived` twice with different ids. **The aggregate has to.** That's why `pay()` ignores an order that's already paid, and `cancel()` one that's cancelled:

<<< @/snippets/ddd/order.ts#cancel

What a handler does outside the database, such as charging a card, isn't undone when the message fails. Give such calls [an id that stays the same](/guide/message-attributes/message-id) when they're repeated.

## See also

- [Retries and dead letters](/guide/recoverability)
- [Checking a store](/ddd/stores#check-it), which tries two changes at once
