---
title: Publishing events
titleTemplate: 'Domain events, integration events and the outbox in TypeScript | @node-ts/ddd'
description: Publish the domain events of a DDD aggregate as integration events, in the transaction that saves it, so that neither is lost. With a transactional outbox in TypeScript.
---

# Publishing events

::: info This page needs the bus
Here, [@node-ts/bus](/guide/concepts) delivers the events of an aggregate to other services. The library works [without it](/ddd/repositories) too.
:::

If an order is saved and its event is lost, it's never shipped. If the event is sent and the order isn't saved, that's worse. With the bus, a repository keeps both in one database transaction, or neither.

## Domain and integration events

An aggregate records **domain events**. Other services get **integration events**. They often have the same name, so it's tempting to use one class for both. Don't:

| A domain event                      | An integration event                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| Belongs to one service              | Is a promise to other services                                                |
| Has whatever that service needs     | Has the few facts that others need                                            |
| Can be renamed or split at any time | Is [hard to change](/guide/messages/changing-a-message) once others handle it |
| Is a class in the domain            | Is a [message](/guide/messages/events) of the bus                             |

The messages have a file of their own:

<<< @/snippets/ddd/messages.ts#events

**What belongs to the order is a class here, and what others are told isn't.** Messages are made with [`defineEvent()` and `defineCommand()`](/guide/messages#declaring-messages), throughout this guide, so that you can tell the two apart: `new OrderCancelled({ reason })` is the order's own, and `messages.OrderCancelled({ orderId })` is for others. Messages that are classes work just as well.

Their names start with the service that owns them, such as `sales/`, as in [splitting a system](/guide/splitting-a-system#who-owns-a-message).

## Turning one into the other

The repository's `publish` map says what to tell others about each domain event, or `'private'` for nothing. If one is missing, it doesn't compile:

<<< @/snippets/ddd/order-publishing.ts#repository

The domain's `OrderCancelled` has the reason, which may be something private that the customer wrote. The message hasn't. And nobody else needs to know that a note was changed.

## Putting it together

The bus' [outbox](/guide/outbox) stores the messages in your database, in the same transaction as the order, and sends them once that's committed. `busStore()` has [your store](/ddd/stores) use that transaction too:

<<< @/snippets/ddd/order-bus.ts#configure

Its second argument gets the transaction from the bus. It's `postgresTransaction` for `pg` and `mongoSession` for MongoDB. For an ORM, copy the function from [Using an ORM with the outbox](/guide/outbox-orms), such as `transactionDb()` for Drizzle.

## Change one in a handler

Pass the handler's `ctx`:

<<< @/snippets/ddd/order-handlers.ts#handlers

Outside a handler, such as in a route, `bus.transaction()` gives a `ctx`. It takes the place of [your own transaction](/ddd/repositories#add-one):

<<< @/snippets/ddd/order-bus.ts#transaction

The events that `change()` and `add()` return were published already.

## When something fails

If anything throws, nothing is kept, and the message is [tried again](/guide/recoverability). Nothing tries `bus.transaction()` again, so a route answers with the error.

If you catch an error inside a handler or `bus.transaction()`, it depends:

- **Ones you may well expect:** after `AggregateNotFound`, `AggregateAlreadyExists` or an error that your aggregate threw, the rest of the work is kept.
- **Any other that `add()` or `change()` throws:** nothing is kept, even if you catch it. In a handler, the message is tried again. `bus.transaction()` rejects with `TransactionRolledBack`.

## Moving to the bus

An aggregate and its store stay as they are. To move a repository that saves in your own transactions:

1. Add `publish`, and wrap the store in `busStore()`.
2. Pass `ctx` instead of your transaction. The compiler finds each call that doesn't yet.
3. Remove what you did with the returned events, if the bus does it now.

A repository without `publish` refuses a `ctx`, with `PublishMissing`, so that no event is lost by mistake. **Don't get round that with `postgresTransaction(ctx)`**, or what your ORM has for it. It compiles, but the order is saved and nobody hears of its events. If there's nothing to tell others yet, make each event `'private'`.

## Reacting in the same service

If something else in the same service has to follow, such as a list of open orders:

- handle the published message there too, if it can happen a moment later, or
- write it in the same handler, through the same `ctx`, if it can't wait.

## See also

- [Several aggregates and workflows](/ddd/workflows)
- [Transactional outbox](/guide/outbox)
- [Where the messages live](/guide/splitting-a-system#where-the-messages-live), when several services use them
