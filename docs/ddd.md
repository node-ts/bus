---
title: Domain-driven design (DDD)
titleTemplate: ':title in TypeScript and Node.js | @node-ts/ddd'
description: What domain-driven design (DDD) is, when to use it, and how to get there from plain TypeScript functions, one step at a time, on your own ORM or SQL.
---

# Domain-driven design (DDD)

Domain-driven design (DDD) is a way to build software around the rules and the words of the business it's for. This guide teaches the parts that a Node.js developer needs, with one example: an order that protects its own rules.

`@node-ts/ddd` is a small library for the part that's easy to get wrong: saving such an order when others may be changing it too. It works in the transactions of your own ORM or driver.

**The library doesn't need the bus that the rest of this site is about, and the bus doesn't need DDD.** Together, they also tell other services what happened to an order. [What needs the bus](#with-the-bus) is marked.

## When to use DDD

Use DDD for the parts of your system where the rules are complicated, and plain queries for everything else. Most systems need both.

**Use it when:**

- **Several rules decide whether a change is allowed.** An order can be cancelled, but not once it's paid for.
- **The same data is changed from several places.** The customer, a support agent and the payment provider can all change an order, and each has to follow the same rules.
- **Two changes at once could do harm**, such as a payment that arrives while the order is being cancelled.

**Don't use it when:**

- **You save what you're given**, such as a customer's address or a product's description.
- **You only read data**, such as for a report, a list or a search.
- **There's one rule in one place.** A single `update` with a `where` is enough.

**If you're not sure, ask what could go wrong if someone edited the row by hand.** If the worst is a wrong value that you can correct, use a plain query. If you could ship an order that was never paid for, use DDD.

In a shop, orders, payments and stock usually need it. Customer profiles, product pages and reports usually don't. Start with the one part where mistakes cost the most.

## From plain functions to DDD

These two functions change an order without DDD. They look right, and work when they're tried one at a time. The numbers mark what's hard to maintain, or goes wrong. `OrderRequest` has the `pool`, the `broker` and the `orderId`, and `totalOf()` adds up the lines of an order:

<<< @/snippets/ddd/introduction/start.ts#functions

1. **The rules are spread out.** Each function has its own `if`s. One for support agents needs them again, and nothing says so when it leaves one out.
2. **Someone isn't told.** If the order is paid for, `cancelOrder` returns without a word, and the customer still waits for an answer. Every function has to think of everyone who should hear of it.
3. **Two changes at once.** If the payment arrives between the two queries of `cancelOrder`, the order is cancelled although it's paid for, and nobody gives the money back.
4. **A lost event.** If the broker is down, the order is cancelled and nobody hears of it. Trying again doesn't help: the order is cancelled by then, so the function returns.

Each step below solves the problem with its number.

### 1. Put the rules in one place

The rules move into a class, with a method for each thing the business does with an order. [`OrderState`](/ddd/aggregates#the-state-and-the-events) is plain data: an id, the lines and a status.

<<< @/snippets/ddd/introduction/rules.ts#order

Between reading and publishing, `cancelOrder` now asks the order, and saves what comes out:

<<< @/snippets/ddd/introduction/rules.ts#cancel

`receivePayment` does the same with `pay()`. DDD calls such an object an **aggregate**: data that changes together, with the rules that protect it.

- **Why not a shared `canCancel()`?** Each function would still have to remember to call it. Nobody can call `cancel()` and skip its rule.
- **Why not `setStatus()`?** Then the caller decides what's allowed. `cancel()` and `pay()` are also the words that the business uses, so you can talk about the code with people who don't write any.

### 2. Record what happened

The functions still work out from the status whom to tell. The order knows better, so it says what happened, in **domain events**. From here on, the code uses the library, which is one package:

```sh
npm i @node-ts/ddd
```

<<< @/snippets/ddd/introduction/order.ts#events

`Order` now extends `Aggregate<OrderState, OrderEvent>`, which holds the state and the events. Each method calls `record()` with what happened and the fields that it changes:

<<< @/snippets/ddd/introduction/order.ts#cancel

Each function publishes whatever the order recorded, without an `if`:

<<< @/snippets/ddd/introduction/events.ts#cancel

When it's too late to cancel, that's an event too, so the customer can be told that the order goes ahead. And only `record()` changes the state now, which nothing outside the order can call.

- **Why not publish in `cancel()` itself?** The order isn't saved yet at that point. It would also need the broker, and so would every test of a rule.
- **Why not throw when it's too late to cancel?** That's ordinary business, and not a failure. [When the answer is no](/ddd/aggregates#when-the-answer-is-no) says when to do which.

### 3. Notice changes at the same moment

A **repository** loads the order, calls your function and saves the order, but only if nobody else has saved it in between:

<<< @/snippets/ddd/introduction/repository.ts#repository

To notice that, the table gets a `version` column, which goes up with each change. The update only counts if the version is still the one that was loaded:

```sql
update orders set …, version = 2 where id = $1 and version = 1
```

If the payment was first, this changes no row, and `change()` throws. [`tryAgain()`](/ddd/concurrency#two-changes-at-once) then runs it all again with the order as it is by now, which is paid for, so `cancel()` refuses. You write that update once, in the [store](/ddd/stores) of three queries, `orderStore`. [`inTransaction()`](/ddd/repositories#change-one) opens the transaction. An ORM has its own.

- **Why not only a transaction?** By default, Postgres lets both read the order before either saves it, so the second still overwrites the first.
- **Why not `and status = 'awaiting-payment'` in the update?** That works, and is all you need for one rule. But it writes the rule a second time, in SQL, and each function needs its own.

### 4. Publish the events reliably {#with-the-bus}

::: info This step is optional, and needs the bus
If no other service has to hear of an order, stop at step 3.
:::

An event is only safe if it's saved in the same transaction as the order, and sent once that's committed, however often that takes. That's called an **outbox**. You can build one, or use that of [@node-ts/bus](/guide/outbox). The functions become handlers of its messages:

<<< @/snippets/ddd/introduction/on-the-bus.ts#repository

`publish` says what others are told about each event. If you forget one, it doesn't compile. `busStore()` has the same store use the transaction of the bus. `changeOrder()` is gone, since the bus opens the transaction, sends the messages, and handles a message again if someone else changed the order in the meantime.

- **Why not publish inside the transaction of step 3?** If it's rolled back after that, others have heard of something that never happened.
- **Why not send the domain events themselves?** Other services come to depend on what they get. Here, they aren't told the customer's reason, and you can change your own events freely. What they get is called an [integration event](/ddd/integration-events).

### The final version

The order, with all of its rules:

<<< @/snippets/ddd/introduction/order.ts#order

And what changes it:

::: code-group

<<< @/snippets/ddd/introduction/repository.ts#functions [After step 3]

<<< @/snippets/ddd/introduction/on-the-bus.ts#functions [After step 4, with the bus]

:::

**What's gone:**

1. The rules are in one class. A function for support agents is one more call of `cancel()`.
2. The order says what happened, and all of it is published.
3. A payment and a cancellation at the same moment can't overwrite each other.
4. With the bus, no event is lost. Without it, this problem is still there.

**What it costs:**

- **It isn't less code.** The order and its functions are about as long as what we started with, and the store adds about 40 lines for each kind of aggregate. `inTransaction()` and `tryAgain()`, which the bus makes unnecessary, are another 50. After that, a new function takes a few lines.
- **There's more to know:** aggregates, domain events, repositories and a `version`.
- **Every change has to go through the order.** An `update` from elsewhere gets round the rules, and isn't noticed.

In return, you can [test every rule](/ddd/testing) without a database. The rest of the guide uses this same order, and adds `place()` for a new one and `changeNote()`.

## Bounded contexts

The same word means different things in different parts of a business. Take "order" in a shop:

- **To Sales**, it's lines, a price, and whether it can still be cancelled.
- **To Billing**, it's an amount that has to be paid, or given back.
- **To Shipping**, it's a weight and an address, and it doesn't exist until it's paid for.

One `Order` class for all three would change whenever any of them does, and have fields that most of its users must ignore. So each part has its own, with only what it needs, and that part is a **bounded context**. It's often a service, with its own data. All they share is the order's id, and the messages in which they tell each other what happened: Billing publishes `PaymentReceived`, and Sales marks its own order as paid.

The order in this guide is the one of Sales. [Splitting a system into services](/guide/splitting-a-system) helps to find the contexts in yours.

## What the library does

It loads and saves aggregates, as in step 3, and can publish their events on the bus. It also has [tests for your queries](/ddd/stores#check-it), which you run on your own database.

It needs Node.js 24 or later, and works with any ORM or driver that has transactions. It has no decorators and no dependencies, and doesn't need a container. The base class is optional: [plain functions](/ddd/functions) work too.

**Event sourcing is something else.** There, the events are what's stored, and the state is worked out by replaying them. Here, the state is stored, and the events say what changed. DDD needs no event sourcing, and this library doesn't do it.

## Where to go next

Follow the [tutorial](/ddd/tutorial) to build this from an empty folder, or read on with [Aggregates and domain events](/ddd/aggregates). You can start without the bus, and [add it later](/ddd/integration-events#moving-to-the-bus): the order and its queries stay the same.

These pages need the bus:

- [Publishing events](/ddd/integration-events)
- [Several aggregates and workflows](/ddd/workflows), for work that DDD gives to a **process manager**

## See also

- [Common mistakes](/ddd/common-mistakes)
- [Upgrading from 0.2](/ddd/upgrading)
- [Splitting a system into services](/guide/splitting-a-system), for finding the bounded contexts
