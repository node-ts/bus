---
title: Changing a message
description: Add, rename or remove a field of a message, or replace the message, without breaking the services that use it while they're deployed one by one.
---

# Changing a message

Add an optional field whenever you like. For almost anything else, such as renaming a field or changing its type, declare a new message with a new name, and move to it in three steps: **the services that receive it handle both, then the senders switch, then you remove the old one**. This page says which change needs what, and goes through the steps.

The reason for the care is that old and new always meet. Services are deployed at different times, a rolling deployment runs two versions of one service side by side, and an old message can still arrive weeks later from [delayed delivery](/guide/delayed-delivery) or a [dead letter queue](/guide/dead-letters).

## What your change needs

| Change                                                            | What to do                                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Add an optional field                                             | Deploy in any order. [Handle it being missing](#adding-a-field)                                                                 |
| Add a field that receivers can't do without                       | Deploy every sender first. Deploy the receivers once the messages without it have been handled                                  |
| Accept more, such as another value of an enum                     | Deploy every receiver first, then the senders                                                                                   |
| Remove a field                                                    | Stop reading it in every receiver, then stop sending it                                                                         |
| Rename a field, change its type or meaning, or rename the message | [Replace the message](#replacing-a-message)                                                                                     |
| Add a message                                                     | [Provision](/guide/provisioning) and deploy the services that handle it first. A message that no service handles yet is dropped |
| Remove a message                                                  | Stop sending it, wait until none are left, then remove its handlers and [prune](/guide/pruning)                                 |

"First" means that the deployment has finished, and that no instance of the old version is running. If a service both sends and receives the message, it counts as both.

## Adding a field

Make it optional, so that the compiler makes each handler deal with a message that doesn't have it:

<<< @/snippets/changing-a-message.ts#optional-field

Services that don't know the field ignore it. They only need the new version of the message when they want to use it.

If the message has a [schema](/guide/messages/schemas#changing-a-schema), make the field optional there or give it a default, and never make the schema strict: a strict one refuses fields it doesn't know, so an old instance dead-letters the message. If the field is a `Date` or a class, [generate the message types](/guide/serializers/message-types) again.

## Replacing a message

Say that `OrderPlaced` has its address as one line of text, and it has to become an object. Sales publishes the event, and Shipping and Billing handle it. Declare the new message next to the old one:

<<< @/snippets/changing-a-message.ts#messages

<Steps>

1. **Every receiver handles both**

   Add a handler for the new message to each service that handles the old one, and leave the old one in place:

   <<< @/snippets/changing-a-message.ts#handle-both

   Provision and deploy each service, in any order. Nothing sends the new message yet, so there's no hurry, and teams can do it when it suits them. A [workflow](/guide/workflows) that handles the old message needs the new one too.

   **Don't go on until all of them are done.** A service that isn't subscribed to the new message yet doesn't get those that are sent, and no error says so.

2. **Senders switch**

   Send the new message instead of the old one. Provision and deploy each sender, in any order. While a sender is being deployed, its old instances send the old message and its new ones the new message, so each order is still sent once.

3. **Remove the old message**

   Once no instance of any sender sends it, make sure that none are left. One that arrives when its handler is gone is retried and then dead-lettered, or lost if it's sent after you prune:

   - **Delayed messages.** Those that senders stored for [later](/guide/delayed-delivery) wait in their database. Wait until this counts none, on Postgres:

     ```sql
     select count(*) from workflows.outgoing_messages
     where message->>'$name' = 'my-app/sales/order-placed';
     ```

     on MySQL and MariaDB:

     ```sql
     select count(*) from workflows.bus_outgoing_messages
     where message_name = 'my-app/sales/order-placed';
     ```

     or on MongoDB, where a `$` is stored as `%24`:

     ```js
     db.outgoingmessages.countDocuments({
       'message.%24name': 'my-app/sales/order-placed'
     })
     ```

   - **Messages in a queue, or waiting to be retried.** With the default policy, one can be retried for [41 minutes](/guide/recoverability#the-default-policy). So wait an hour from when the last was sent, and longer if a receiver has a backlog.
   - **Dead letters.** [Look](/guide/dead-letters) for the message's name in the dead letter queue of each receiver, and replay or delete those that you find while the handler is still there.

   Then, for each receiver, remove the handler, provision and deploy. Once no instance of the version before is running, [prune](/guide/pruning#when-to-prune) the subscription, or [remove it by hand](/guide/recoverability#leftover-subscriptions) on the brokers that can't prune. Remove the message once nothing imports it.

</Steps>

To go back at any point, deploy the previous version of the service you're on. Up to step 3, every receiver handles whatever arrives. After it, start again from step 1.

::: warning Don't publish both
Publishing the old and the new event side by side looks easier, but a service that moves from one to the other gets every order twice, once in each form, and handles both while its versions overlap. If you can't reach everyone who handles an event, so that you have to publish both, tell them that their handlers must be [idempotent](/guide/message-attributes/message-id) while they change over.
:::

A [command](/guide/messages/commands) is replaced the same way. It has one receiver, the service that owns it, so step 1 is a single deployment.

## What `$version` is for

`$version` is a note to people, and to handlers that choose to read it. The bus sends it with the message and never looks at it: it doesn't route by it, convert anything, or refuse a version it doesn't know.

- **Increase it when you change the fields** of a message that keeps its name. Then the body of a dead letter shows which version its sender used, and a handler can tell a field that's missing from one that wasn't there yet.
- **It doesn't make a breaking change safe.** You could send a new shape under the same name and have each handler look at `$version`. But an old handler that doesn't look would then misread it. With a new name, it's never given a message it doesn't know.

It's unrelated to the `$version` of a [workflow's state](/guide/workflows/state), which the bus manages.

## See also

- [Splitting a system into services](/guide/splitting-a-system#who-owns-a-message), for who decides on a change
- [Message schemas](/guide/messages/schemas#changing-a-schema), for changing a schema
- [Deploying](/guide/deploying), for the order of provisioning, rolling out and pruning
