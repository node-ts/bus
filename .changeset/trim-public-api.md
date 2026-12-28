---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
---

**Breaking:** remove exports that nothing used, before 2.0 freezes them (#444): the `BusInitializeOptions` type and `assertUnreachable()`. `SqsTransport.queueUrl` and `deadLetterQueueUrl` can only be read.

`HandlerRegistry`, `DefaultHandlerRegistry`, `DefaultMessageSerializer`, `isClassHandler` and `sleep` in `@node-ts/bus-core`, and `fromMessageAttributeMap` in `@node-ts/bus-sqs`, are marked `@internal`. They're for the `@node-ts` packages, and can change in a minor version.
