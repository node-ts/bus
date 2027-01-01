---
title: Idempotent handlers and duplicate messages
description: Why a message can be handled twice, and how to make a handler idempotent, with a key in your own table, a provider's idempotency key or the inbox.
---

# Idempotent handlers and duplicate messages

The bus delivers each message at least once, so a handler can get the same one twice. A handler is **idempotent** if handling a message twice has the same result as handling it once. This page covers why duplicates happen, how to make a handler idempotent, and [which way to use when](#which-to-use).

## Why a message is handled twice

- **The process stops before the message is deleted.** The handler has done its work, but the queue doesn't know that, so it delivers the message again.
- **A handler fails halfway.** The bus [retries](/guide/recoverability) the message, and each try runs all of its handlers from the start. What an earlier try did in another system, or wrote outside the [outbox](/guide/outbox)'s transaction, is done again.
- **A handler takes longer than [it may](/guide/long-running-processes#how-long-a-handler-can-take).** The queue delivers the message again while the first run is still going, so two copies can be handled at the same moment.
- **The message is sent again.** The outbox does that if the process stops between sending a message and removing it from the table, and you do it when you [replay a dead letter](/guide/dead-letters#replay-or-delete).
- **The service that sent it handled its own message twice.** Without the outbox, it sends everything again, with new ids.
- **Someone asks twice.** A customer clicks twice, or another service publishes the same news again.

In all but the last two, each copy has the same [`messageId`](/guide/message-attributes/message-id). In those there are two messages, each with an id of its own, so only what's in them shows that they mean the same.

## Work that's idempotent already

Setting an order's status to `shipped` or deleting a row has the same result however often it's done, so it needs nothing more. Adding 10 to a balance, charging a card or sending an email does.

Messages can also arrive out of order. If a copy of an old message could overwrite something newer, save the time or version that the message carries, and ignore one that's older than what you have.

## A key in your own table

Save the work under a key that's the same for every copy, and have the database refuse the second:

<<< @/snippets/idempotent-handlers.ts#own-key

- **Leave it to a primary key or a unique index.** Looking for the row first and then inserting it isn't enough, since two copies can look at the same moment.
- **Send what follows even if the row was there.** An earlier try may have stopped between the insert and the message. The message can then be published twice, so it gets a `messageId` made from the key, rather than a new one each time. The [inbox](#the-inbox) of a service that handles it then recognises the copy.
- **Use a key from your business where there is one**, such as the order's id. It also recognises two messages that ask for the same thing. Use the `messageId` if each message counts, such as when a customer may buy the same item twice.
- **If the work isn't an insert**, such as adding to a balance, insert the key and make the change in one transaction, and leave the change out if the key was there. Give each handler keys of its own, such as `reserve-stock:<messageId>`. A message's handlers all get the same `messageId`, so with one key between them, only the first does its work.

## A provider's idempotency key

A call to another system isn't part of any transaction of yours. If the process stops just after a card was charged, the next try charges it again. So many providers accept an **idempotency key** with a call, and don't repeat one they've seen:

<<< @/snippets/idempotent-handlers.ts#provider-key

- **Make the key from the message**, either its `messageId` or what's in it. A random one made in the handler is new on each try.
- **Give each thing you do a key of its own.** A refund for the same order needs another key than the charge.
- **A new request from the customer needs a new key**, but a retry by the bus doesn't. Some providers also repeat a failure for the same key, so if a card is declined and the customer tries another, put the number of the payment attempt in the message and the key.
- **Check how long the provider remembers keys.** The [default policy](/guide/recoverability#the-default-policy) retries for about 41 minutes, but a dead letter may be replayed days later. Before you replay one after the provider has forgotten its key, ask the provider whether the work was done.

If the provider has no such keys, pass it a reference of yours, and ask whether it has one with that reference before you call. Two copies that are handled at the same moment can still both get through.

## The inbox

With [`withOutbox()`](/guide/outbox), the bus recognises copies for you. It records the `messageId` of each message in the same transaction as your data, and skips the handlers if the service has already handled that message. So what a handler writes in that transaction is written once, and needs no key. [The inbox](/guide/outbox#the-inbox) says how it works, and it's the same on Postgres, MySQL, MariaDB and MongoDB, which needs a replica set or a sharded cluster.

It doesn't help with:

- **Calls to other systems.** If a try fails after the call, the next one makes the call again.
- **Writes outside the transaction**, such as to another database.
- **Two messages that ask for the same thing**, since their ids differ. If you send them yourself, such as for an HTTP request that's repeated, [give both the same id](/guide/message-attributes/message-id#setting-your-own-id).
- **Messages without a `messageId`**, such as those from another system.
- **Copies that arrive more than 7 days later.**

## Which to use

A handler that does several of these needs each of them.

| What the handler does                                          | What to use                                                                                                                             |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Sets a value, or deletes something                             | Nothing, unless an old copy could [overwrite something newer](#work-that-s-idempotent-already)                                          |
| Writes to the database that the bus' persistence uses          | The inbox, and write in [its transaction](/guide/outbox#writing-your-own-data-in-the-transaction)                                       |
| Writes to another database, or on a bus without `withOutbox()` | A key in your own table                                                                                                                 |
| Calls another system                                           | Its idempotency key, with the inbox or without                                                                                          |
| Gets requests that someone can make twice                      | A key from your business, with the inbox or without                                                                                     |
| Starts a [workflow](/guide/workflows)                          | The inbox. To have only one for each order, [start it by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key) as well |

## See also

- [Message ids](/guide/message-attributes/message-id), to read them or set your own
- [Transactional outbox](/guide/outbox)
- [Retries and dead letters](/guide/recoverability)
- [Concurrent changes and duplicates](/ddd/concurrency), for domain-driven design
