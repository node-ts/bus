> These are the docs of 1.x, which is unmaintained; for 2.x see https://node-ts.github.io/bus.

# Message attributes

Additional metadata can be added to any type of message as attributes alongside the actual message.

When sending via a transport (eg: SQS, RabbitMQ) the message is sent in a message envelope. [Commands](messages/commands.md) and [events](messages/events.md) are serialized into the message body, whilst attributes are added to the message header.

Attributes are designed to hold data that is related to technical concerns of routing the message, or auditing/logging information such as details around the originator.&#x20;
