---
title: Domain-driven design (DDD)
titleTemplate: ':title in TypeScript and Node.js | @node-ts/ddd'
description: What domain-driven design (DDD) is, when to use it, and how to get there from plain queries in TypeScript, one step at a time, on your own ORM or SQL.
---

# Domain-driven design (DDD)

Domain-driven design (DDD) is a way to build software around the rules and the words of the business it's for. This guide teaches the parts that a Node.js developer needs, with one example: an order that protects its own rules.

`@node-ts/ddd` is a small library for the part that's easy to get wrong: saving such an order when others may be changing it too. It works in the transactions of your own ORM or driver.

**The library doesn't need the bus that the rest of this site is about, and the bus doesn't need DDD.** Together, they also tell other services what happened to an order. [What needs the bus](#with-the-bus) is marked.

## When to use DDD

Use DDD for the parts of your system where the rules are complicated, and plain queries for everything else. Most systems need both.

**Use it when most of these are true:**

- **Several rules decide whether a change is allowed.** An order can be cancelled, but not once it's paid for, and money that arrives after a cancellation goes back.
- **The same data is changed from several places.** The customer, a support agent and the payment provider can all change an order, and each has to follow the same rules.
- **Two changes at once could do harm**, such as a payment that arrives while the order is being cancelled.

**Don't use it when:**

- **You save what you're given**, such as a customer's address or a product's description.
- **You only read data**, such as for a report, a list or a search.
- **There's one rule in one place**, such as stock that can't go below zero. A single `update` with a `where` is enough, if you check whether it changed a row.

**If you're not sure, ask what could go wrong if someone edited the row by hand.** If the worst is a wrong value that you can correct, use a plain query. If you could ship an order that was never paid for, use DDD.

In a shop, orders, payments and returns usually need it. Customer profiles, product pages and reports usually don't. Start with the one part where mistakes cost the most.

## From plain queries to DDD

These two functions change an order without DDD. They work when they're tried one at a time. The numbers mark what goes wrong, or is hard to maintain. `OrderRequest` has the `pool`, the `broker` and the `orderId`, and `totalOf()` adds up the lines of an order:

<<< @/snippets/ddd/introduction/start.ts#functions

1. **The rules are spread out.** Each function has its own `if`s. One for support agents needs them again, and nothing warns you if it leaves one out.
2. **Someone isn't told.** If the order is paid for, `cancelOrder` returns without a word, and the customer still waits for an answer.
3. **Two changes at once.** If the payment arrives between the two queries of `cancelOrder`, the order is cancelled although it's paid for, and nobody gives the money back.
4. **A lost event.** If the broker is down, or the process stops just before the last line, the order is cancelled and nobody hears of it. Trying again doesn't help, since the order is cancelled by then.

Each step below solves the problem with its number. To stay short, nothing checks that the order exists until the repository of step 3.

### 1. Put the rules in one place

The rules move into a class, with a method for each thing the business does with an order. [`OrderState`](/ddd/aggregates#the-state-and-the-events) is plain data: an id, the lines and a status.

<<< @/snippets/ddd/introduction/rules.ts#order

`cancelOrder` now reads the whole order, asks it, and saves what comes out:

<<< @/snippets/ddd/introduction/rules.ts#cancel

`receivePayment` does the same with `pay()`, and then looks at the new status to choose between `OrderPaid` and `RefundDue`. DDD calls such an object an **aggregate**: data that changes together, with the rules that protect it.

- **Why a class?** It doesn't have to be one. [Functions](/ddd/functions) that take the state and return the new one work as well.
- **Why not a shared `canCancel()`?** Each function would still have to remember to call it. Nobody can call `cancel()` and skip its rule.
- **Why not `setStatus()`?** Then the caller decides what's allowed. And `cancel()` and `pay()` are the words of the business, which DDD calls the **ubiquitous language**.

### 2. Record what happened

The functions still work out from the status whom to tell. The order knows better, so it records what happened, in **domain events**, with the library:

```sh
npm i @node-ts/ddd
```

<<< @/snippets/ddd/introduction/order.ts#events

`DomainEvent()` makes a class from the event's `type` and the fields that it has, if any.

`Order` now extends `Aggregate<OrderState, OrderEvent>`, which holds the state and the events. Each method calls `record()` with what happened and the fields that change. `cancel()` takes the reason, for its event:

<<< @/snippets/ddd/introduction/order.ts#cancel

Each function saves the order if it changed, and publishes whatever it recorded. No `if` decides whom to tell:

<<< @/snippets/ddd/introduction/events.ts#cancel

When it's too late to cancel, that's an event too, so the customer can be told, each time they ask. And only `record()` changes the state now, which nothing outside the order can call.

- **Why not publish in `cancel()` itself?** The order isn't saved yet. And every test of a rule would need a broker.
- **Why not throw when it's too late to cancel?** An error suggests trying again, and a paid order stays paid. [When the answer is no](/ddd/aggregates#when-the-answer-is-no) says when to do which.

### 3. Notice changes at the same moment

A **repository** loads the order, calls your function and saves the order, but only if nobody else has saved it in between. `defineRepository()` is the library's. The rest is yours, and you can copy ours: [`orderStore`](/ddd/stores) with three queries, [`inTransaction()`](/ddd/repositories#change-one) and [`tryAgain()`](/ddd/concurrency#two-changes-at-once).

<<< @/snippets/ddd/introduction/repository.ts#repository

`cancelOrder` is now [one call](#the-final-version) of `changeOrder()`. To notice other changes, the table gets a `version`, which goes up with each one:

```sql
alter table orders add column version integer not null default 1
```

The store only updates the version that it loaded:

```sql
update orders set …, version = 2 where id = $1 and version = 1
```

If the payment was first, this changes no row, and `change()` throws. `tryAgain()` then loads the order again, which is paid for by now, so `cancel()` refuses. After three attempts, it throws.

**Everything that updates an order has to raise its version.** Until all of your code does, such as while you deploy this, changes can still be overwritten.

- **Why not only a transaction?** By default, Postgres lets both read the order before either saves it, so the second still overwrites the first. Locking the row with `select … for update` does work, if every function remembers to. A store [can do it](/ddd/stores#the-rules-for-a-store) for all of them.
- **Why not `and status = 'awaiting-payment'` in the update?** That works if you also check that it changed a row, and is all you need for one rule. But it repeats the rule in SQL, and each function needs its own.

### 4. Publish the events reliably {#with-the-bus}

::: info This step is optional, and needs the bus
If no other service has to hear of an order, stop at step 3.
:::

An event is only safe if it's saved in the same transaction as the order, and sent once that's committed, as often as it takes. That's called an **outbox**. You can build one, or use [that of the bus](/guide/outbox). With either, an event can arrive twice, so [its handler has to cope](/guide/idempotent-handlers), as `pay()` does.

<<< @/snippets/ddd/introduction/on-the-bus.ts#repository

`publish` turns each event into one of the [`messages`](/ddd/integration-events#domain-and-integration-events) that others get. If you forget one, it doesn't compile. `busStore()` has your store use the transaction of the bus, which needs [`withOutbox()`](/ddd/integration-events#putting-it-together).

The functions become [handlers](#the-final-version), which get a message, and `ctx` with that transaction. The bus does the work of `changeOrder()`: the transaction, sending the messages, and trying again if someone else changed the order.

Whoever sends `CancelOrder` doesn't wait for the outcome, which is an event. A route can also [change the order itself](/ddd/integration-events#change-one-in-a-handler), but the bus doesn't try that again.

- **Why not publish inside the transaction of step 3?** If that's rolled back, others have heard of something that never happened.
- **Why not send the domain events themselves?** Other services come to depend on what they get, called an [integration event](/ddd/integration-events). Here, they don't get the customer's reason, and you can change your own events freely. A part of the business with its own idea of an order is a [bounded context](/ddd/bounded-contexts){#bounded-contexts}.

### The final version

The order, with all of its rules:

<<< @/snippets/ddd/introduction/order.ts#order

And what changes it. Without the bus, these functions call `changeOrder()` from step 3. With it, they're handlers that use `orders` from step 4:

::: code-group

<<< @/snippets/ddd/introduction/repository.ts#functions [Without the bus]

<<< @/snippets/ddd/introduction/on-the-bus.ts#functions [With the bus]

:::

**What became of the four problems:**

1. The rules are in one class. A function for support agents is one more call of `cancel()`.
2. The order says what happened, and all of it is published.
3. A payment and a cancellation at the same moment can't overwrite each other.
4. With the bus, no event is lost. Without it, this problem is still there.

**What it costs:**

- **It isn't less code.** The order and its functions are about as long as what we started with. A store adds about 40 lines for each kind of aggregate, and `inTransaction()` and `tryAgain()`, which handlers on the bus don't need, another 50.
- **There's more to know:** aggregates, domain events, repositories and a `version`.
- **Every change has to go through the order.** An `update` from elsewhere gets round the rules, and isn't noticed.
- **The bus, if you use it, is one more thing to run**, with its own tables, and a broker or [PostgreSQL alone](/transports/postgres).

In return, you can [test every rule](/ddd/testing) without a database. The rest of the guide uses this order, and adds `place()` and `changeNote()`.

## What the library does

It saves aggregates, and can publish their events. It needs Node.js 24 or later, but no decorators, container or other packages.

**Event sourcing is something else.** There, the events are stored, and the state is worked out from them. Here, the state is stored. DDD doesn't need event sourcing, and this library doesn't do it.

## Where to go next

Follow the [tutorial](/ddd/tutorial) to build this from an empty folder, or read on with [Aggregates and domain events](/ddd/aggregates). You can [add the bus later](/ddd/integration-events#moving-to-the-bus): the order and its queries stay the same.

Two pages need the bus: [Publishing events](/ddd/integration-events), and [Several aggregates and workflows](/ddd/workflows), for what DDD calls a **process manager**.

## See also

- [Bounded contexts](/ddd/bounded-contexts)
- [Common mistakes](/ddd/common-mistakes)
- [Upgrading from 0.2](/ddd/upgrading)
