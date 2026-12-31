---
title: Domain and integration events
titleTemplate: 'Domain events vs integration events in TypeScript | @node-ts/ddd'
description: The difference between domain events and integration events in DDD, why to keep them apart, and how to turn one into the other in TypeScript.
---

# Domain and integration events

An aggregate records **domain events**. Other services get **integration events**. They often have the same name, so it's tempting to use one class for both. This page says why not to.

| A domain event                      | An integration event                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------- |
| Belongs to one service              | Is a promise to other services                                                |
| Has whatever that service needs     | Has the few facts that others need                                            |
| Can be renamed or split at any time | Is [hard to change](/guide/messages/changing-a-message) once others handle it |
| Is a class in the domain            | Is a [message](/guide/messages/events) of the bus                             |

## Turning one into the other

The messages have a file of their own:

<<< @/snippets/ddd/messages.ts#events

The repository's `publish` map connects the two:

<<< @/snippets/ddd/order-repository.ts#repository

The domain's `OrderCancelled` has the reason, which may be something private that the customer wrote. The message hasn't. And nobody else needs to know that a note was changed.

Import the messages as `messages.OrderCancelled`, so that it's always clear which of the two you mean. Their names start with the service that owns them, such as `sales/`, as in [splitting a system](/guide/splitting-a-system#who-owns-a-message).

## Reacting in the same service

If something else in the same service has to follow, such as a list of open orders:

- handle the published message there too, if it can happen a moment later, or
- write it in the same handler, through the same `ctx`, if it can't wait.

## See also

- [Changing a message](/guide/messages/changing-a-message)
- [Where the messages live](/guide/splitting-a-system#where-the-messages-live), when several services use them
