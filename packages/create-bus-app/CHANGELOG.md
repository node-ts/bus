# @node-ts/create-bus-app

## 2.0.0

### Minor Changes

- 25f6698: Add `@node-ts/create-bus-app` (#269). `npm create @node-ts/bus-app` creates a TypeScript service on Postgres, RabbitMQ, Amazon SQS or Redis, with Postgres or MongoDB as its persistence. It has a handler, a workflow with a timeout, tests of both, and a Dockerfile and Docker Compose file to run it. See [Creating a service](https://node-ts.github.io/bus/getting-started/create-app).

### Patch Changes

- 526a49b: Each package's description, keywords, homepage and README now say what it does and which other packages it needs, and the `@node-ts/bus-core` README starts with a saga you can run as it is (#256).
