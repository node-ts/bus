# @node-ts/bus-nats

## 2.5.0

### Minor Changes

- d22bd94: A transport for NATS JetStream, on NATS 2.12.4 or later (#349). Each service has a durable consumer for the messages it handles. NATS holds back retries until they're due, and keeps dead letters until you replay or remove them with `bus failed`. `bus provision`, `bus prune` and `bus.health()` work with it. See https://node-ts.github.io/bus/transports/nats.

### Patch Changes

- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0
