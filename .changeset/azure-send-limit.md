---
'@node-ts/bus-azure-service-bus': patch
---

Stop trying to send a stored message once the bus' time limit is up (#437). The Azure client went on for minutes, so after a lost connection it sent messages that the bus had already sent again. A message that was already written to a connection that stops answering can still arrive twice.
