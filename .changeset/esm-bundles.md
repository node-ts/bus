---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': patch
---

A service bundled with esbuild as an ES module no longer throws `Dynamic require of "node:util" is not supported` when it starts (#379). `@node-ts/bus-core` needs no options, and the drivers of most adapters need a banner: see [Bundling](https://node-ts.github.io/bus/guide/bundling) for what each package needs, and for AWS Lambda.

**Breaking:** the default logger no longer uses the `debug` package. `DEBUG` takes the same patterns, and output that's piped to a file is the same. In a terminal, logs now start with the time instead of being coloured and ending with `+0ms`, and `DEBUG_*` variables such as `DEBUG_DEPTH` do nothing.

A minified service also works without keeping class names. A send-only bus with message types provisions its topics, where some minifiers made it provision none. `withHandler()` accepts a class with no name, and `withWorkflow()` accepts different classes with the same name, so `WorkflowNameAlreadyRegistered` is only thrown for the same class twice, or two `defineWorkflow` states with the same `$name`.

**Breaking:** `jest.mock('node:crypto')` and `jest.mock('node:timers/promises')` no longer reach the bus. Replace the function on the module instead, such as with `jest.spyOn(crypto, 'randomUUID')`.
