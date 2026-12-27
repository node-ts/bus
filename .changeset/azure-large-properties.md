---
'@node-ts/bus-azure-service-bus': patch
---

Dead-letter messages that have almost all the properties Service Bus allows (#417). Service Bus refused them with their failure metadata and delivered them again, for ever.

- The `bus-failure` property is shortened to the room the message's own properties leave: first the error's stack, then its message. If there's no room, the message only has its dead letter reason, and a warning is logged with the failure.
- A message that's too large to retry is dead-lettered with the error its handler threw. Service Bus accepted some of the copies it retries with and never delivered them, and refusing others made the retries of other messages fail at the same time.
- A message whose retry Service Bus doesn't accept within 10 seconds, such as when it's throttling, is delivered again at once rather than after 5 minutes.
- Messages settled at the same moment keep their own outcomes. The Azure client could complete a message that was being dead-lettered, which lost it, or dead-letter one that had been handled, when the one delivered just before it was settled at the same time.
