---
'@node-ts/bus-sqs': patch
---

Fix the clients `SqsTransport` creates when it isn't given any (#466):

- They use the region in `queueArn`, as the names of the queue and topics do. They used `awsRegion`, or else `AWS_REGION`, so requests failed when that was another region. A send-only bus with a `queueArn` now reads the account and region from it too, so it no longer needs `awsAccountId` and `awsRegion`, and ignores them if they differ.
- With `withConcurrency()` above 50, handled messages are deleted straight away. The AWS SDK's limit of 50 connections had deletes wait for polls to end, which could take longer than the visibility timeout, so messages were handled twice. An `SQSClient` you pass in keeps its own limit: set `maxSockets` above the concurrency.
- They're destroyed when the bus is disposed. Clients you pass in aren't.

**Breaking:** the default `SNSClient` uses the region in `queueArn` too. If `resolveTopicArn` names topics in another region, pass an `SNSClient` for that region, or sends to them fail with `Invalid parameter: TopicArn`.
