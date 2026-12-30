---
'@node-ts/bus-sqs': minor
---

`SqsTransport` makes fewer requests, which AWS bills for (#384). Messages of one type that are sent at the same moment are published up to 10 in a request, so a handler that publishes 100 events makes 10 requests instead of 100. When a bus has many messages to delete at once, it also deletes up to 10 in a request. That starts to matter at a concurrency of about 25. Receiving still takes a request for each message.

There's nothing to set, and it needs no new permissions. A message that's sent by itself leaves as soon as before. If one message of a request fails, only that one is sent again, and its `send()` or `publish()` rejects with the same error as before. FIFO queues and topics still get a request for each message.

- **Tests that mock `SNSClient` or `SQSClient`** now also see `PublishBatchCommand` and `DeleteMessageBatchCommand`, when several messages are sent or handled at once.
- **AWS' own tracing**, such as OpenTelemetry's instrumentation of the AWS SDK, can show a request for several messages in the trace of the first one. `@node-ts/bus-opentelemetry` still traces each message.

It was tested on LocalStack, and not on AWS itself.
