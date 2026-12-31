---
'@node-ts/bus-google-pubsub': patch
---

Fail quickly with the configured emulator address when an initial provisioning or resource check cannot reach Pub/Sub (#545). Cloud Pub/Sub and ordinary request deadlines after the emulator answers are unchanged.
