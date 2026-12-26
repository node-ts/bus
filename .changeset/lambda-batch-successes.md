---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs-lambda': minor
---

`BusSqsLambdaReceiver` no longer has successful records handled again when another record in the batch fails (#395). Without `reportBatchItemFailures`, it deletes the records that were handled from the transport's queue before it fails the invocation, so only the failed ones are delivered again. A delete that fails is logged and doesn't hide the handler's error. On a FIFO queue, handled records that follow a failed one in the same message group are kept, so the group is still handled again in order. Behaviour with `reportBatchItemFailures` is unchanged.

`Receiver.toReceiveResult(failures, batch)` gets a second argument, a `ReceivedBatch` with the `handled` messages and `deleteMessages(messages)`, for receivers whose host retries the whole batch. It only deletes handled messages: any other is logged and kept. A receiver that implements the hook itself can ignore the argument. **Breaking:** `BusSqsLambdaReceiver.toReceiveResult()` now needs it and returns a promise, so a receiver that wraps or extends `BusSqsLambdaReceiver` must pass `batch` on and await the result.
