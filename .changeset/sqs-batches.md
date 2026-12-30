---
'@node-ts/bus-sqs': minor
---

`SqsTransport` makes fewer requests, which AWS bills for (#384). Messages of one type that are sent at the same moment are published up to 10 in a request, so a handler that publishes 100 events makes 10 requests instead of 100. Receiving and deleting still take a request for each message.

There's nothing to set, and it needs no new permissions. A message that's sent by itself leaves as soon as before. If SNS doesn't confirm one message of a request, only that one is sent again, and its `send()` or `publish()` rejects with the same error as before. If a request is throttled or gets no answer, every message in it rejects. FIFO topics still get a request for each message.

**If something of yours sits between the bus and SNS**, check that it handles `PublishBatchCommand` as well as `PublishCommand`. Middleware on your own `SNSClient`, and instrumentation of the AWS SDK, that only handle `PublishCommand` don't see messages that are sent together. Any trace context they add to each message is then missing. OpenTelemetry's `@opentelemetry/instrumentation-aws-sdk` is one of these. The bus never read that context, but the receive spans of that instrumentation link to it if `sqsExtractContextPropagationFromPayload` is on, and so can other subscribers of the topic. `@node-ts/bus-opentelemetry` still links each message to where it was sent.

Tests with a mock `SNSClient` that only stubs `PublishCommand` work as before. One that throws for any other command has to handle `PublishBatchCommand` too.

It was tested on LocalStack, and not on AWS itself.
