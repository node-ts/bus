---
title: Bounded contexts
titleTemplate: ':title in DDD, with an example | @node-ts/ddd'
description: What a bounded context is in domain-driven design (DDD), shown with one order that means something else to Sales, Billing and Shipping.
---

# Bounded contexts

A **bounded context** is a part of a system in which each word has one meaning, with its own model of what it works with. This page shows why one class for the whole business doesn't work, and what the parts share instead.

## One word, several meanings

The same word means different things in different parts of a business. Take "order" in a shop:

- **To Sales**, it's lines, a price, and whether it can still be cancelled.
- **To Billing**, it's an amount that has to be paid, or given back.
- **To Shipping**, it's a weight and an address, and it doesn't exist until it's paid for.

One `Order` class for all three would change whenever any of them does, and have fields that most of its users must ignore. So each part has its own, with only what it needs. The order in this guide is the one of Sales.

## What they share

A bounded context is often a service, with its own data. All they share is the order's id, and the messages in which they tell each other what happened: Billing publishes `PaymentReceived`, and Sales marks its own order as paid.

Those messages are [integration events](/ddd/integration-events#domain-and-integration-events). The domain events of an aggregate stay inside its context.

## See also

- [Splitting a system into services](/guide/splitting-a-system), for finding the contexts in yours
- [Publishing events](/ddd/integration-events), from one context to another on the bus
- [Aggregates and domain events](/ddd/aggregates)
