# Examples

Projects on [@node-ts/bus](https://node-ts.github.io/bus) that run as they are. Copy a folder out of the repository to start from it: each installs the packages from npm.

| Example                                 | What it shows                                                                                                                                                                                         | Needs Docker |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| [order-fulfilment](./order-fulfilment/) | Three services and a saga on RabbitMQ and Postgres. The [tutorial](https://node-ts.github.io/bus/tutorial) builds it from an empty folder                                                             | Yes          |
| [ddd-order](./ddd-order/)               | Domain-driven design: an aggregate that's saved in Postgres, and whose events are published on the bus. The [DDD tutorial](https://node-ts.github.io/bus/ddd/tutorial) builds it from an empty folder | Yes          |
| [sqs-lambda](./sqs-lambda/)             | Handlers in an AWS Lambda function, which reads an SQS queue, on LocalStack                                                                                                                           | Yes          |
| [inversify](./inversify/)               | Class handlers that get their dependencies from a container                                                                                                                                           | No           |

To create a service of your own on the broker and database of your choice, run `npm create @node-ts/bus-app`.
