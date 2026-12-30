---
'@node-ts/bus-test': minor
---

Add `messageTopicTests(createTransport)`, a suite for transports with a topic or exchange for each message (`hasMessageTopics`). It checks what they do with a message whose topic wasn't provisioned (#483).
