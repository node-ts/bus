---
'@node-ts/create-bus-app': minor
---

Apps created with NestJS have a `health.controller.ts`, which answers `/health/live` and `/health/ready` from `bus.health()`, for the health probes of Kubernetes and others (#382).
