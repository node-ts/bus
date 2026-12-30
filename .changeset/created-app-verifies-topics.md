---
'@node-ts/create-bus-app': minor
---

New services don't start when the topic or exchange of a message they list with `withSentMessages()` is missing, on a transport that has one for each message (#483). On SQS, a deployed service needs the `sns:GetTopicAttributes` permission for that, which `bus provision --permissions` prints.
