> These are the docs of 1.x, which is unmaintained; for 2.x see https://node-ts.github.io/bus.

# Transports

A transport is a message queue that's able to receive messages. By default **@node-ts/bus** runs with an in memory queue transport, which is only really useful for development environments.

When running in production, choose from one of the following officially supported transports:

* [Amazon Simple Queue Service (SQS)](transports/amazon-sqs.md)
* [Particular RabbitMQ](transports/rabbitmq.md)
* [Redis](transports/redis.md)

These transports are interchangeable and you write your message and handler definitions agnostic of the underlying transport.
