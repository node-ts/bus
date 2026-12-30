---
'@node-ts/bus-sqs': patch
---

The message of a `MessageNotSendable` for something SNS or SQS refused as invalid has AWS' name for the error, but no longer its text, which could quote a value of the message. That text is still on the error's `cause` (#410).
