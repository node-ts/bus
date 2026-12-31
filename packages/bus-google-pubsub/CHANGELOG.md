# @node-ts/bus-google-pubsub

## 2.5.0

### Minor Changes

- 2394a2b: Add `GooglePubSubTransport`, which runs the bus on Google Cloud Pub/Sub. It has a topic per message and a subscription for each service, retries after a delay of up to 366 days, dead letters with `bus failed`, `bus provision` with the roles that are needed, `bus prune`, and `bus.health()`. See https://node-ts.github.io/bus/transports/google-pubsub.

### Patch Changes

- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0
