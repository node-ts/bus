---
'@node-ts/bus-core': minor
'@node-ts/bus-messages': minor
'@node-ts/bus-cli': minor
'@node-ts/bus-test': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-mongodb': minor
---

Every bus is now isolated from other buses in the same process (#299).

- **Breaking:** a bus used inside another bus' handler no longer inherits the `correlationId` and sticky attributes of the message being handled, and its `failMessage()` and `returnMessage()` throw `FailMessageOutsideHandlingContext` / `ReturnMessageOutsideHandlingContext` instead of acting on the other bus' message through its own transport. Each bus has its own handling and lifecycle context, and `messageHandlingContext` is no longer exported: use `bus.getHandlingContext()` to read the message a bus is handling.
- **Breaking:** a transport instance can only be used by one bus, since it holds one queue and one connection. `build()` throws the new `TransportAlreadyInUse` for a transport another bus uses.
- **Breaking:** serializers and persistence can be shared by several buses. `Serializer.deserialize` and `toClass` take the bus' message types as an optional last argument, and `JsonSerializer` holds no state. Persistence adapters store and return plain JSON values, and the bus restores workflow state with its own serializer and message types, so `@node-ts/bus-postgres` and `@node-ts/bus-mongodb` no longer use `coreDependencies.serializer`. A shared persistence is disposed when the last bus that uses it is disposed.
- **Breaking:** `defaultLoggerFactory` is replaced by `createDefaultLoggerFactory()`, so each bus has its own logger cache.
- Generated message types are given to each bus with `Bus.configure().withMessageTypes(...messageTypes)`, which takes the `messageTypes` export of one or more generated files and can be called more than once. `mergeMessageTypes()` merges several the way the bus does.
- `@node-ts/bus-test` exports its fixtures' generated `messageTypes`, which its suites pass to their buses.
