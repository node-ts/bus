---
title: Amazon SQS
titleTemplate: ':title and SNS in TypeScript | @node-ts/bus'
description: Send events and commands between TypeScript services on Amazon SQS and SNS, with retries and dead letters, using @node-ts/bus-sqs.
---

# Amazon SQS

[Amazon SQS](https://aws.amazon.com/sqs/) is a fully managed queue service from AWS. `@node-ts/bus-sqs` publishes each message to an SNS topic and subscribes your service queue to the topics of the messages it handles. `bus provision` creates the topics, queues and subscriptions at deploy time, or you can manage them yourself. This page covers installing, configuring and provisioning it.

<PackageBadge pkg="bus-sqs" />

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-sqs @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-sqs @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-sqs @node-ts/bus-core
```

:::

Configure an `SqsTransport` and pass it to the bus configuration:

<<< @/snippets/amazon-sqs.ts#configure

The transport uses the AWS SDK's default credentials, such as the role of an ECS task or an EC2 instance, or the `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` environment variables, and sends its requests to the region in `queueArn`, or else to `awsRegion`. What the role needs is under [Deploy permissions](#deploy-permissions) and [Runtime permissions](#runtime-permissions). Pass your own `SQSClient` and `SNSClient` from `@aws-sdk/client-sqs` and `@aws-sdk/client-sns` as the second and third constructor arguments to configure them, or to give `SNSClient` the topics' region when `resolveTopicArn` names another than the queue's. If they use another endpoint, see [Custom endpoints](#custom-endpoints).

With a concurrency above 50, give an `SQSClient` you pass in a `requestHandler` whose `httpsAgent` has a higher `maxSockets` than the concurrency. Each waiting request for messages holds a connection, and the AWS SDK opens at most 50 by default, so deleting a handled message could wait until it's delivered again. The default client has no limit.

## Configuration

Give each service its own `queueName` and `deadLetterQueueName`, [unique in the account and region](/guide/deploying#naming-queues). Every service that leaves `deadLetterQueueName` out shares the queue `dlq`, which makes its messages hard to [replay](/guide/dead-letters).

Give either `queueArn`, or `awsAccountId`, `awsRegion` and `queueName`. A send-only bus needs `queueArn`, or `awsAccountId` and `awsRegion`.

| Option                   | Default                                    | Description                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awsAccountId`           |                                            | The account of the queues and topics.                                                                                                                                                                                                                                                           |
| `awsRegion`              |                                            | The region of the queues and topics.                                                                                                                                                                                                                                                            |
| `queueName`              |                                            | The queue that receives this service's messages.                                                                                                                                                                                                                                                |
| `queueArn`               |                                            | The ARN of the service queue, instead of `queueName`. The account, region and name are read from it, even if other options give them too.                                                                                                                                                       |
| `deadLetterQueueName`    | `dlq`                                      | The name of the dead letter queue.                                                                                                                                                                                                                                                              |
| `deadLetterQueueArn`     |                                            | The ARN of an existing dead letter queue. Takes precedence over `deadLetterQueueName`.                                                                                                                                                                                                          |
| `maxReceiveCount`        | `15`                                       | How many receives before SQS's redrive policy moves a message to the dead letter queue. A backstop for [messages that never finish](/guide/recoverability#messages-that-never-finish): keep it above the [recoverability policy's](/guide/recoverability#the-sqs-redrive-policy) `maxAttempts`. |
| `visibilityTimeout`      | `30`                                       | The service queue's visibility timeout in seconds. The bus renews it while a message is handled, so it's how long a message waits after its process stopped.                                                                                                                                    |
| `maxMessageSize`         | `262144` (256 KiB)                         | The most bytes a message can have, with its attributes. See [Limits](#limits).                                                                                                                                                                                                                  |
| `waitTimeSeconds`        | `10`                                       | The long polling wait when receiving. `0` turns on short polling. Longer waits make shutdown slower.                                                                                                                                                                                            |
| `messageRetentionPeriod` | `1209600` (14 days)                        | How long the dead letter queue keeps messages, in seconds. At least 60.                                                                                                                                                                                                                         |
| `queuePolicy`            | allows SNS topics in the same account      | The access policy `bus provision` sets on the service queue. It's never set at runtime.                                                                                                                                                                                                         |
| `resolveTopicName`       | the `$name` with invalid characters as `-` | Maps a message's `$name` to its SNS topic name, for example to add an environment prefix.                                                                                                                                                                                                       |
| `resolveTopicArn`        | `arn:aws:sns:<region>:<account>:<topic>`   | Maps a topic name to its ARN.                                                                                                                                                                                                                                                                   |
| `verifyQueuePolicy`      | `false`                                    | Whether `initialize()` also checks the service queue has an access policy. Needs `sqs:GetQueueAttributes`.                                                                                                                                                                                      |

## Custom endpoints

The default clients send every request to the endpoint set in the environment with `AWS_ENDPOINT_URL`, or `AWS_ENDPOINT_URL_SQS` and `AWS_ENDPOINT_URL_SNS`, such as LocalStack or a VPC endpoint.

An `SQSClient` you pass in needs one more setting. By default the AWS SDK sends requests for a queue to the host in its URL, which is AWS, even when `AWS_ENDPOINT_URL` is set. Set one of these on the client:

- `endpoint`, to give the endpoint in code
- `useQueueUrlAsEndpoint: false`, to use the endpoint from the environment

An `SNSClient` doesn't use queue URLs, so it needs no extra setting.

A [return address](#replies) that's a URL on the endpoint, such as a LocalStack queue URL set as `replyTo`, is also only accepted with one of these settings, or the default client. Its scheme, host and port must be the endpoint's: `localhost`, `127.0.0.1` and a Compose host name such as `localstack` don't match each other. The exception is `localhost.localstack.cloud`, which LocalStack puts in the queue URLs it returns. It's accepted on any port, unless the endpoint is on AWS. The URLs the bus sets itself have an AWS host, and work with any endpoint.

[Replies](#replies) to queues in other regions go to the same endpoint. A VPC endpoint only serves its own region, so to reply across regions with one set in the environment, pass an `SQSClient` with neither setting. All of its requests for a queue then go to the public AWS endpoint of the queue's region, including those for this service's own queue.

The default clients also use FIPS and dual-stack endpoints when `AWS_USE_FIPS_ENDPOINT` or `AWS_USE_DUALSTACK_ENDPOINT` is `true`, including for replies to queues in other regions. SQS doesn't have a FIPS endpoint in every region, so with FIPS turned on, replies to a queue in a region without one fail.

## Provisioning

The transport creates nothing when the service starts. Create its resources at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. It provisions:

| Type               | Resource                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sns-topic`        | A topic for each message the bus handles, has message types for or lists with [`withSentMessages()`](/guide/provisioning#what-gets-provisioned), named by `resolveTopicName`.           |
| `sqs-queue`        | The dead letter queue, with `messageRetentionPeriod`, and the service queue, with `visibilityTimeout` and a redrive policy to the dead letter queue after `maxReceiveCount` receives.   |
| `sns-subscription` | A subscription of the service queue to the topic of each message it handles, and to each `topicIdentifier` of a [custom handler](/guide/messages/system-messages), which isn't created. |
| `sqs-queue-policy` | The service queue's access policy, below.                                                                                                                                               |

A send-only bus only provisions topics. Provisioning an existing queue updates its `VisibilityTimeout` and `RedrivePolicy` if they differ from the configuration, and sets its policy. Other attributes that you set on them yourself, such as [encryption](#encryption), are kept.

Provisioning doesn't set how long the service queue keeps messages, so that's SQS's default of 4 days. **A message that waits longer is deleted**, such as when the service is stopped for a week. To keep messages for up to 14 days, raise it once the queue exists:

```sh
aws sqs set-queue-attributes --queue-url <service queue URL> --attributes MessageRetentionPeriod=1209600
```

### Deploy permissions

The credentials that run `bus provision` need this policy. Here, the queues are `reservations-service` and `reservations-service-dead-letter`, and every message's `$name`, which its topic is named after, starts with `reservations/`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["sns:CreateTopic", "sns:Subscribe"],
      "Resource": "arn:aws:sns:<region>:<account>:reservations-*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "sqs:CreateQueue",
        "sqs:GetQueueAttributes",
        "sqs:SetQueueAttributes"
      ],
      "Resource": "arn:aws:sqs:<region>:<account>:reservations-service*"
    }
  ]
}
```

They need `sns:CreateTopic` on the topic of every message the service handles or sends, including those of other services, and `sns:Subscribe` on those it handles and on the topics of its [custom handlers](/guide/messages/system-messages). `bus provision --dry-run` lists them all.

### The queue policy

SNS can only deliver to a queue whose policy allows it. Unless you pass a `queuePolicy`, provisioning sets this one, which lets any SNS topic in the queue's account and region send to it:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "node-ts-bus-topic-subscriptions",
      "Principal": { "Service": "sns.amazonaws.com" },
      "Effect": "Allow",
      "Action": "sqs:SendMessage",
      "Resource": ["arn:aws:sqs:<region>:<account>:*"],
      "Condition": {
        "StringLike": { "aws:SourceArn": "arn:aws:sns:<region>:<account>:*" }
      }
    }
  ]
}
```

To tighten it, for example to only the bus' topics, pass your own `queuePolicy`. It replaces this one, so it must let SNS send to the queue too.

::: warning A queue without this policy receives nothing
SNS silently drops what it can't deliver, so if the queue is created by other tooling without a policy that lets the topics send to it, the service starts and no message ever arrives. Set `verifyQueuePolicy: true` to have `initialize()` check the queue has a policy, which needs `sqs:GetQueueAttributes` on it. It only checks that a policy exists, not that it lets the topics send to the queue.
:::

### Runtime permissions

Once provisioned, the service only sends, receives and checks. `bus provision --dry-run --permissions` prints the exact IAM policy for a bus, with the ARN of each topic and queue. It allows:

| Action                                                                   | On                                                                                                                         | Why                                                                                                                                                            |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sns:Publish`                                                            | each of the bus' topics, or every topic for a scheduler, or every topic that starts with `resolveTopicName`'s fixed prefix | sending and publishing                                                                                                                                         |
| `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility` | the service queue                                                                                                          | receiving, settling and retrying                                                                                                                               |
| `sqs:SendMessage`                                                        | the dead letter queue                                                                                                      | dead-lettering                                                                                                                                                 |
| `sqs:GetQueueUrl`                                                        | the service and dead letter queues                                                                                         | checking the queues exist at `initialize()`                                                                                                                    |
| `sqs:GetQueueAttributes`                                                 | the service and dead letter queues                                                                                         | on the service queue, reading its visibility timeout to [renew messages](#renewing-messages). On both, checking the queue policy with `verifyQueuePolicy`      |
| `sns:ListSubscriptionsByTopic`                                           | each topic the queue subscribes to                                                                                         | checking the topics and subscriptions exist at `initialize()`                                                                                                  |
| `sns:GetTopicAttributes`                                                 | each of the bus' topics                                                                                                    | checking the topics of what it sends at `initialize()`, with `withResourceVerification({ sentMessages: true })`, and of [schedules](/guide/recurring-messages) |

A service that [replies](#replies) also needs `sqs:SendMessage` on the queues of the services it replies to. Name those queues, or their accounts, rather than allowing `*`, since the sender of a request chooses where its reply goes. `sqs:GetQueueUrl`, `sns:ListSubscriptionsByTopic` and `sns:GetTopicAttributes` are only needed while `initialize()` checks resources, which `withResourceVerification(false)` turns off.

`initialize()` checks the queues and each subscription, which also shows whether its topic exists, at most 10 calls at a time. It only checks the topics of messages the bus sends with [`withResourceVerification({ sentMessages: true })`](/guide/provisioning#checking-the-messages-a-bus-sends), and without it a send-only bus checks nothing. A publish to a topic that doesn't exist throws SNS' `NotFoundException`, and one that the service isn't allowed to make its `AuthorizationErrorException`. The transport adds the message, the topic and how to provision it to their text. When the service's policy doesn't cover a topic, SNS can refuse the publish whether or not the topic exists, so one that isn't provisioned can look the same. A custom handler's topic may be in another account, whose owner has to allow `sns:ListSubscriptionsByTopic`: when that's refused, the transport logs a warning and carries on.

### Renewing messages

The bus [renews a message](/guide/long-running-processes#how-long-a-handler-can-take) while it's handled, with `sqs:ChangeMessageVisibility`. It renews for the visibility timeout that the queue really has, since other tooling may have set it, so it reads that with `sqs:GetQueueAttributes`: before it receives its first message, and again before it first renews a message that was received since. That's about one request for each third of the timeout at most, and none if your handlers are faster than that.

If SQS doesn't answer the first read within 5 seconds, or it fails, the bus receives messages without renewing them, and tries again with each receive. It logs a warning once that has failed twice.

You can **raise the timeout** on the queue while the service runs. SQS can take a minute to apply it everywhere, so a message received in that minute may still get the old one. **Restart the service after you lower it**, or it renews too late for handlers that take longer than the new one.

If the bus isn't allowed to read it, such as because its role was made for an earlier version, it logs one warning and renews nothing: a handler then has the queue's visibility timeout to finish. If you called `withMaxLeaseRenewal()`, `initialize()` throws `SqsVisibilityTimeoutUnknown` instead, unless `withResourceVerification(false)` turned its checks off.

SQS holds a message for at most 12 hours after it was received, however often it's renewed.

#### Handlers that outlast the timeout {#outlasted-timeout}

A handler can still fail after its message's visibility timeout has ended, such as when it blocked the event loop or went on after `ctx.signal` was aborted. Another instance may have the message by then, so the bus leaves it as it is, and SQS delivers it again:

- **If it was to be retried**, the next delivery is the retry.
- **If it was to be dead-lettered**, the bus does that once the same instance receives it again, without running the handler. The dead letter has the [failure metadata](/guide/recoverability#failure-metadata) of the handler's error. Until then, the message has the [outcome](/guide/wide-events#what-an-event-holds) `settlement-failed`, with the error `SqsMessageNoLongerHeld`. Dead-lettering it later is logged as a warning, but isn't reported as another outcome, so have alerts look for `settlement-failed` too.
- **If another instance receives it first**, or the service was restarted, its handler runs again. When it takes too long there as well, that goes on until an instance gets the message a second time, or it has been received `maxReceiveCount` times. The [redrive policy](/guide/recoverability#the-sqs-redrive-policy) then moves it, without failure metadata.

On a queue that you made **without a redrive policy**, nothing is sure to end that, so the bus dead-letters the message straight away. Two instances that had it can then each add a dead letter. To avoid that, give the queue a redrive policy. It can be to any queue, and the bus notices when you add or remove one while it runs. The bus also dead-letters straight away when it isn't allowed to read the queue's attributes.

### Encryption

SQS encrypts new queues with keys of its own, which needs nothing from you. To use a KMS key instead, use a customer managed one: SNS can't deliver to a queue that's encrypted with the AWS managed key, `alias/aws/sqs`, since you can't change that key's policy.

1. **Let SNS use the key**, in the key's policy. Without this, SNS can't deliver to the queue, and the service receives nothing:

   ```json
   {
     "Effect": "Allow",
     "Principal": { "Service": "sns.amazonaws.com" },
     "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
     "Resource": "*"
   }
   ```

2. **Let the service's role use it**, with `kms:Decrypt` to receive messages and `kms:GenerateDataKey` to dead-letter them. It needs both on the key of a topic it publishes to, if that's encrypted, and on the key of a queue it [replies](#replies) to. `bus provision --permissions` doesn't include these.
3. **Set the key on both queues** after provisioning them. Provisioning again keeps it:

   ```sh
   aws sqs set-queue-attributes --queue-url <queue URL> --attributes KmsMasterKeyId=<key ARN>
   ```

[Key management](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-key-management.html) in the SQS guide has the details, such as limiting the key's policy to your own topics.

### Managing resources yourself

When the queues and topics are created by other tooling, such as CDK, CloudFormation or Terraform, `bus provision --dry-run --json` lists what the bus needs, with each queue's attributes and the policy. Configure the transport with the queues' ARNs:

<<< @/snippets/amazon-sqs.ts#existing-resources

`initialize()` checks the service queue, the dead letter queue, and each subscription of the service queue and its topic exist, and throws `ResourcesNotProvisioned` naming any that are missing.

### Pruning

[`bus prune`](/guide/pruning) removes the service queue's subscriptions to topics the bus no longer handles, including the topics of custom handlers that were removed. SNS can't list the subscriptions of one queue, so the transport reads every subscription with `ListSubscriptions`, and only considers those whose endpoint is the service queue's ARN: other queues' subscriptions to the same topics are left as they are. It never deletes a topic or queue, or changes the queue policy.

`ListSubscriptions` only returns the subscriptions owned by the caller's account, in the region of the transport's SNS client. A subscription of the queue made from another account, such as to a topic another account owns and subscribed from there, or to a topic in another region, is never found, so it's never pruned. Remove those by hand.

It reads each subscription's attributes with `GetSubscriptionAttributes`, and leaves, with a warning, any the transport wouldn't have made: those with raw message delivery, a filter policy, a redrive policy or a subscription role. A subscription that's still pending confirmation can't be removed, so it's skipped with a warning too. So is one to a topic outside the accounts and regions of the bus' own topics, as `resolveTopicArn` resolves them, including the topic of a removed custom handler: remove those by hand. A plain subscription made by hand to a topic in the same account and region looks like the bus' own, so it's removed unless `--keep` names its topic.

It throws `PruneResourcesMissing`, removing nothing, when the queue isn't subscribed to a topic the bus handles, unless it's run with `--allow-missing`. When the topic is in another account and its subscription isn't listed, the transport asks the topic with `ListSubscriptionsByTopic`. If that's refused, or the topic is in another region than the queue, the subscription can't be checked, so it counts as missing: allow the deploy credentials to call it, or check the subscription yourself and pass `--allow-missing`. Only a custom handler's topic outside the accounts and regions of the bus' own topics is logged as a warning instead, since nothing there is ever removed.

On top of provisioning's permissions, the deploy credentials need:

| Action                          | On                                                | Why                                                 |
| ------------------------------- | ------------------------------------------------- | --------------------------------------------------- |
| `sns:ListSubscriptions`         | `*`, since it isn't scoped to a topic             | finding the service queue's subscriptions           |
| `sns:GetSubscriptionAttributes` | the topics the queue is subscribed to, or `*`     | leaving the subscriptions the transport didn't make |
| `sns:ListSubscriptionsByTopic`  | the topics it handles in other accounts, if any   | checking the queue is still subscribed to them      |
| `sns:Unsubscribe`               | the topics the queue is unsubscribed from, or `*` | removing the subscriptions, with `--apply`          |

## Message attributes

Attributes are sent as SNS message attributes named `attributes.<key>`, `stickyAttributes.<key>`, `correlationId`, `messageId`, `sentAt` and `replyTo`. Strings use the `String` type and numbers `Number`. SNS has no boolean type, so booleans are sent as `String.boolean`, with the value `true` or `false`, and read back as booleans. Keep this in mind when writing SNS subscription filter policies. Empty strings are left out, because SNS rejects them.

### Limits

The transport [refuses](/guide/message-attributes#attributes-the-broker-refuses) a message that SNS would, with `MessageNotSendable`, before anything is sent or stored:

- One over **256 KiB**, which is its body and the name, type and value of each attribute. SNS topics accept up to 1 MiB if you raise their `MaximumMessageSize`. Once you've raised it for every topic the service sends to, set `maxMessageSize` to the same number of bytes. Give services that share a persistence the same value, since each sends the messages the others store.
- One with an attribute or [header](/guide/middleware#transport-headers) whose **name**, with its prefix, is over 256 characters, or has anything but letters, digits, `_`, `-` and single periods between them.
- One with an attribute whose **value** is a number that's `NaN` or infinite, or text with a character over `#xFFFF`, such as an emoji. The message itself can have them.
- One whose **`$name`** is 100 characters or more, since it's published as the subject.

SNS also reserves header names that start with `AWS.` or `Amazon.`, in any case. The transport doesn't check for those, since SNS defines some of its own.

The attributes include the [sticky attributes](/guide/message-attributes#attributes-the-broker-refuses) and correlation id of the message being handled, which its sender chose. A [reply](#replies) goes straight to an SQS queue with its attributes in its body, so only two limits apply: 1 MiB in all, and no `#xFFFE` or `#xFFFF` characters.

## Replies

A [reply](/guide/workflows/request-reply) from `ctx.reply()` isn't published to SNS. It's sent straight to the requester's queue with `SendMessage`, so it isn't delivered through a subscription and no other queue receives it. The requester's transport still subscribes its queue to every message it handles, including its replies, so a reply type that's also published elsewhere reaches it that way too.

The queue is the request's return address, the `replyTo` attribute. The SQS transport stamps the URL of its queue, such as `https://sqs.us-east-1.amazonaws.com/123456789012/orders-service`, so a replier in another account or region sends to it as it is. For a queue in another region, the replier's transport creates a client for that region with its own client's credentials, and reuses it for later replies. It keeps up to 10 of these clients, destroys the one used longest ago when there are more, and destroys the rest at `dispose()`. A bare queue name, such as one set by a sender that isn't on @node-ts/bus, is looked up in the replier's own account and region.

Whoever sends the request chooses its return address, so the transport only accepts:

- the name of a standard queue
- the `https` or `http` URL of a standard queue on an AWS host in any partition, including FIPS, dual-stack, legacy (`us-east-1.queue.amazonaws.com`) and VPC endpoint hosts
- the URL of a queue on the endpoint its client sends requests to, such as LocalStack (see [Custom endpoints](#custom-endpoints))

It takes the region, account and queue name from the address, and nothing else. The request goes to the client's own endpoint, or the public one of the queue's region, and never to the host in the address. Any other address, including one of a FIFO queue, fails the request with `ReturnAddressInvalid`, and the default [recoverability policy](/guide/recoverability) moves the request to the dead letter queue straight away. The error doesn't include the address. Read it from the `replyTo` attribute of the dead-lettered request.

The replying service needs the `sqs:SendMessage` permission on the requester's queue. In another account, the requester's queue policy must also allow it: the [policy provisioning sets](#the-queue-policy) only allows SNS topics in its own account, so pass a `queuePolicy` that allows the replier too. A `queuePolicy` replaces the default policy rather than adding to it, so it must also keep the statement that lets the SNS topics send to the queue.

A sender can have the reply sent to any queue the replier's IAM role allows, including one in the sender's own account if the role allows `sqs:SendMessage` on `*`. Limit the permission to the queues or accounts the service replies to.

The body is in the same SNS envelope as a message delivered from a topic, so the requester reads it like any other message, including in a [Lambda function](/transports/sqs-lambda).

A reply is sent when the handler's outbox is flushed, after the handler resolved. If SQS reports that the requester's queue doesn't exist, the reply throws `EndpointNotFound`, and the default [recoverability policy](/guide/recoverability) moves the request to the dead letter queue straight away, since retrying can't help. Any other error, such as a missing permission, fails the request, which is retried like any failed message, and its handler runs again.

## Messages waiting to be retried

A message that's waiting to be retried is in flight: SQS hides it for the policy's delay. A standard queue allows [about 120,000 messages in flight](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html). At the limit, SQS returns no new messages, and since the transport uses long polling, it gets no error either.

With the default [recoverability policy](/guide/recoverability#the-default-policy), a message that always fails is in flight for about 41 minutes, so around 49 of them a second would reach the limit. The service slows down long before that, since each one is received about 10 times: allow for 10 times its rate when you size the service. A busy topic that the queue is subscribed to but the service doesn't handle can do that, so [remove leftover subscriptions](/guide/recoverability#leftover-subscriptions), and watch the queue's `ApproximateNumberOfMessagesNotVisible` metric.

::: warning FIFO queues
On your own FIFO queues, a message that's being retried blocks the later messages of its group. With the default policy, one message with no handler delays them for about 41 minutes, and several in a group add up, since each is retried in turn: five take over 3 hours. [Discard by name](/guide/recoverability#discarding-them) the messages the service will never handle.
:::

SQS can hide a message for at most 12 hours, counted from when it gets the request that receives it, so the bus cuts a retry delay that would end later, to 30 seconds before then. A [Lambda function](/transports/sqs-lambda)'s event doesn't say when the message was received, and Lambda can hold one for over an hour and a half before a retry, so there delays are cut to about 10 hours.

## Replaying dead letters

[`bus failed --source dead-letters`](/guide/dead-letters) lists a service's dead letters, with why each failed, and replays or removes them, also when services share the queue. It hides them from others while it runs: see [what differs on SQS](/guide/dead-letters#amazon-sqs), and the [permissions](/guide/dead-letters#permissions) it needs.

If each service has a dead letter queue of its own, an [SQS redrive](/guide/dead-letters#amazon-sqs-redrive) moves everything in it back to the service queue. It can't filter, so on a shared queue it sends the messages of every service to one of them. Always name the service queue as its destination, since SQS doesn't know which queue the messages came from.

## Messages that can't be read

The transport reads messages wrapped in an SNS envelope, which is how topics and [replies](#replies) deliver them. Anything else on the queue can't be read: malformed JSON, a message sent straight to the queue, such as an S3 or EventBridge notification, or one from a subscription with raw message delivery on.

Such a message is moved to the dead letter queue the first time it's received, since it would fail the same way every time. Its body and SQS message attributes are unchanged, and its [`bus-failure`](/guide/recoverability#failure-metadata) attribute says why. The error is `SnsEnvelopeMissing` when the body is JSON without an envelope. If adding `bus-failure` takes the message over one of SQS's limits, such as the maximum message size of the dead letter queue, it's moved without it, and the reason is only logged.

If you use your own FIFO queues, the message keeps its message group in the dead letter queue, which SQS requires to be FIFO too. Set `deadLetterQueueArn` to it, since `deadLetterQueueName` can't have the `.` of `.fifo`.

If it still can't be sent to the dead letter queue, for example because the queue was deleted or has a smaller maximum message size than the service queue, it stays on the service queue, the error is logged, and it's tried again after the visibility timeout, until the queue's redrive policy moves it. On a FIFO queue, the later messages of its group wait until then.

In a [Lambda function](/transports/sqs-lambda#records-that-can-t-be-read), these messages are reported to Lambda as failed instead.

## Requests and cost

AWS bills SQS and SNS by the request, and each 64 kB of a request counts as one. This is what the transport makes:

- **Receiving:** one request for each message, and one every `waitTimeSeconds` for each message the bus could handle at once while there are none. See [Concurrency and instances](/guide/scaling-and-monitoring#concurrency-and-instances).
- **Publishing:** messages of one type that are sent at the same moment go together, up to 10 in a request if they fit in `maxMessageSize`. That covers a `Promise.all()` of sends, and what a handler sends, with or without an [outbox](/guide/outbox). A handler that publishes 100 events of one type makes 10 requests. Messages of different types have different topics, so they never share a request.
- **Deleting:** one request for each message.

Nothing waits to be sent with others, so a message that's sent by itself leaves at once. If SNS doesn't confirm one message of a request, only that one is sent again by itself, and only its `send()` or `publish()` rejects if that fails too. A request that's throttled, or that SNS doesn't answer, fails for every message in it: they all reject, because sending them again could deliver them twice.

It needs no settings or extra permissions, since `sns:Publish` covers these requests. On FIFO topics, every message has a request of its own.

### Client middleware and AWS SDK tracing

Messages that are sent together go in a `PublishBatchCommand`. Middleware on an `SNSClient` of your own, and instrumentation of the AWS SDK, that only handle `PublishCommand` don't see them, so any trace context they add to each message is missing.

OpenTelemetry's `@opentelemetry/instrumentation-aws-sdk` is one of these. The bus doesn't use the context it adds, which arrives in the envelope that SNS puts around a message. Without it, that instrumentation's receive spans no longer link to the publisher if you've turned on `sqsExtractContextPropagationFromPayload`, and neither can other subscribers of the topic.

[`@node-ts/bus-opentelemetry`](/guide/opentelemetry) links each message to where it was sent, however it's published.

## Shutting down

A bus that's stopping waits for the receive request in progress, which SQS answers within `waitTimeSeconds`, 10 seconds by default. Ending the request early could hide a message that SQS had just handed over until its visibility timeout, and count as a failed attempt. Docker kills a container after 10 seconds, so [give it 30](/getting-started/shutting-down#in-a-container), or lower `waitTimeSeconds`. Keep `waitTimeSeconds` below the [deadline](/getting-started/shutting-down#giving-it-a-deadline) you give the bus too.

## Running SQS locally

[LocalStack](https://www.localstack.cloud/) emulates SQS and SNS:

```sh
docker run -d -e SERVICES=sqs,sns -p 4566:4566 localstack/localstack
```

Point the default clients at it with environment variables, and use dummy credentials so nothing can reach a real account:

```sh
export AWS_ENDPOINT_URL=http://localhost:4566
export AWS_ACCESS_KEY_ID=test
export AWS_SECRET_ACCESS_KEY=test
```

LocalStack's account id is `000000000000`, so use that as `awsAccountId`. If you pass your own `SQSClient`, `AWS_ENDPOINT_URL` isn't enough: see [Custom endpoints](#custom-endpoints).

## See also

- [Provisioning](/guide/provisioning)
- [AWS Lambda (SQS)](/transports/sqs-lambda)
- [`SqsTransportConfiguration`](/api/bus-sqs/interfaces/SqsTransportConfiguration) in the API reference
