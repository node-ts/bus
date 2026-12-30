# SQS and Lambda

An AWS Lambda function that handles the messages of an SQS queue with [@node-ts/bus](https://node-ts.github.io/bus/transports/sqs-lambda). It runs on [LocalStack](https://github.com/localstack/localstack), so it needs no AWS account.

With Node.js 24 or later, and Docker running, start LocalStack, and create the queue and the topics:

```sh
npm install
docker compose up -d --wait
npm run provision
```

Then bundle the function, create it, and have Lambda read the queue. The first time, this downloads the image that functions run on:

```sh
npm run deploy
```

```text
Deployed reservations, which reads the queue reservations
```

Send it a command:

```sh
npm run send
```

```text
Asked for room-1 for booking-…
```

A few seconds later, it's in the function's log. Until then the command prints nothing, or that the log group doesn't exist, so run it again:

```sh
docker compose exec localstack awslocal logs filter-log-events --region ${AWS_REGION:-us-east-1} \
  --log-group-name /aws/lambda/reservations --query 'events[].message' --output text
```

```text
… Reserved room-1 for booking-… …
```

`docker compose down --volumes` removes it all. After you change the code, do that and start again.

## What's in it

| File in `src`             | What it does                                                              |
| ------------------------- | ------------------------------------------------------------------------- |
| `function.ts`             | The function: passes each batch of messages to the bus                    |
| `bus.ts`                  | Configures the bus, for the function, for provisioning and for the sender |
| `messages.ts`             | The `ReserveRoom` command and the `RoomReserved` event                    |
| `reserve-room-handler.ts` | Handles the command, and publishes the event                              |
| `deploy.ts`               | Creates the function on LocalStack, and has it triggered by the queue     |
| `send-sample.ts`          | Sends the command, for `npm run send`                                     |

## On AWS

Create the function and its trigger with what you deploy with, such as CDK or Terraform. Take over the settings in `deploy.ts`, with `nodejs24.x` as the runtime, and give its role [these permissions](https://node-ts.github.io/bus/transports/sqs-lambda#installation). They include `sns:GetTopicAttributes`, since the bus doesn't start when the topic of a message it sends is missing. Run `npm run provision` before each deployment, without `AWS_ENDPOINT_URL`. Any other service can send to it: a bus with the same messages, on the SQS transport.
