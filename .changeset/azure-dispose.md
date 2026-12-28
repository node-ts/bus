---
'@node-ts/bus-azure-service-bus': minor
---

`bus.dispose()` closes the connection even if Service Bus doesn't answer (#437): after 20 seconds, or as soon as the bus' time to close is up. Before, the connection stayed open, which kept the process running. Whatever still waits for Service Bus then rejects, some of it with the new `AzureServiceBusTransportDisposed`. A client that you passed to the transport is left open.
