---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
---

**Breaking:** remove exports that nothing used, before 2.0 freezes them (#444): the `BusInitializeOptions` and `MessageName` types and `assertUnreachable()`. `SqsTransport.queueUrl` and `deadLetterQueueUrl` can only be read, and are `undefined` until the bus is initialized or provisioned. MIGRATING.md says what to use instead.

`HandlerRegistry`, `HandlerRegistrations`, `HandlerResolver`, `DefaultHandlerRegistry`, `DefaultMessageSerializer`, `isClassHandler`, `isRecoverabilityAction` and `sleep` in `@node-ts/bus-core`, and `fromMessageAttributeMap`, `parseSnsEnvelope` and `toFailedAttempts` in `@node-ts/bus-sqs`, are marked `@internal`. They're for the `@node-ts` packages, and can change in a minor version.
