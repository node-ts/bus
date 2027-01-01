---
title: Concurrent changes and duplicates
titleTemplate: 'Optimistic concurrency for DDD aggregates in TypeScript | @node-ts/ddd'
description: What happens when two people change one DDD aggregate at once, or a request arrives twice. Optimistic concurrency, retries and idempotent aggregates in TypeScript.
---

# Concurrent changes and duplicates

Two people can change one order at the same moment, and a request can arrive twice. This page says what the library does about both, and what's left to you.

## Two changes at once

A payment and a cancellation arrive together. Both load an order that waits for its payment, and each change is allowed on its own. If both were saved, the second would overwrite the first: a paid order would be cancelled.

So each saved order has a `version`, which goes up by one. An order is only saved if its version is still the one that was loaded. This is called **optimistic concurrency**. The second change fails with `AggregateChangedConcurrently`, and nothing of it is saved.

**Then run the whole transaction again.** It loads the order as it is by now, so the order's own rules decide: a paid order [refuses](/ddd/aggregates#when-the-answer-is-no) to be cancelled. A small function does it:

<<< @/snippets/ddd/try-again.ts#try-again

Put it around the transaction, not inside it:

<<< @/snippets/ddd/order-routes.ts#try-again

- **In Postgres, this is for `read committed`**, the default. At a stricter level, try again after the database's own error too, which has the `code` `40001`.
- **In MongoDB, put it around `withTransaction()`**, which only tries again after errors of MongoDB.

Or answer with status 409, and let the person look again. **In a handler of the bus**, you do neither: the bus handles the message again by itself.

Two `change()` calls for one order in the same transaction are no problem. They run one after the other, and the second sees what the first saved.

If many change one aggregate all the time, most of them fail and are tried again. On the bus, a message that has failed 10 times is [dead-lettered](/guide/recoverability#the-default-policy), unless you set another limit. That's a sign that the aggregate is [too large](/ddd/aggregates#how-large-to-make-one). If it isn't, [lock the row](/ddd/stores#the-rules-for-a-store) as you load it.

## The same request twice

**The aggregate has to notice**, whatever asks twice. That's why `pay()` ignores an order that's already paid, and `cancel()` one that's cancelled:

<<< @/snippets/ddd/order.ts#cancel

If nothing was recorded and the state is as it was, the order isn't saved, and its version stays. So the same request four times at once doesn't fail either. A state with more in it than plain objects, arrays, dates and single values, such as a `Map` or a class of your own, is always saved, since a change inside that could be missed.

The bus' [inbox](/guide/outbox#the-inbox) skips a message that the service has already handled. But it knows it by its `messageId`, for 7 days. It can't recognise two messages that say the same, such as when a payment service publishes `PaymentReceived` twice with different ids.

What you do outside the database, such as charging a card, isn't undone when the transaction is rolled back. Give such calls an id that stays the same when they're repeated. On the bus, [make it from the message](/guide/idempotent-handlers#a-provider-s-idempotency-key).

## See also

- [Checking a store](/ddd/stores#check-it), which tries two changes at once
- [Retries and dead letters](/guide/recoverability), on the bus
