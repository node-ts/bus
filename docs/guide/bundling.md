---
title: Bundling
description: Bundle a service or an AWS Lambda function that uses @node-ts/bus with esbuild, as an ES module or CommonJS, and which options each package needs.
---

# Bundling

You can bundle a service into one file with [esbuild](https://esbuild.github.io) (`npm i -D esbuild`), together with the bus and its driver, as an ES module or as CommonJS. AWS Lambda functions are nearly always bundled. This page has the options each package needs.

## Options

For an ES module, add a banner that defines `require`:

```sh
esbuild src/index.ts --bundle --platform=node --target=node24 \
  --format=esm --outfile=dist/index.mjs \
  --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
```

Most drivers are CommonJS, and load Node.js' own modules with `require`, which an ES module doesn't have. Without the banner, the bundle builds, and then throws `Dynamic require of "net" is not supported` when it starts. Keep the name `__createRequire`: a banner that imports `createRequire` under its own name clashes with NestJS 12, and with any file of yours that imports it.

SST and the Serverless Framework already add a `require` of their own to ES modules, so leave the banner out there. With both, the function fails with `Identifier 'require' has already been declared`.

CommonJS needs no banner, but esbuild rejects a top-level `await` in it:

```sh
esbuild src/index.ts --bundle --platform=node --target=node24 \
  --format=cjs --outfile=dist/index.cjs
```

| Package                                                                                                      | ES module                                            | CommonJS                      |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- | ----------------------------- |
| `bus-core`, `bus-messages`, `bus-opentelemetry`                                                              | Nothing extra                                        | Nothing extra                 |
| `bus-sqs`, `bus-sqs-lambda`                                                                                  | Banner, or `--main-fields=module,main`               | Nothing extra                 |
| `bus-rabbitmq`, `bus-redis`, `bus-nats`, `bus-azure-service-bus`, `bus-postgres`, `bus-mysql`, `bus-mongodb` | Banner                                               | Nothing extra                 |
| `bus-google-pubsub`                                                                                          | Banner, and `--define:__dirname=import.meta.dirname` | Nothing extra                 |
| `bus-nestjs`                                                                                                 | Banner, and `--external` [below](#nestjs)            | `--external` [below](#nestjs) |

If you minify, add `--keep-names`. The bus works without it, but minifying shortens or removes the names of classes, both yours and the bus'. An error such as `DelayedDeliveryNotSupported` is then called something like `An` in logs, in the failure stored with a dead-lettered message, and in the `error.type` of [OpenTelemetry](/guide/opentelemetry). The `handlerName` that [middleware](/guide/middleware) gets changes too.

Drivers' optional native addons, such as `pg-native` and MongoDB's `kerberos`, can't be bundled. If you install one, mark it `--external` and deploy it in `node_modules`.

## Bundle all of the bus, or none of it

To leave the bus out of the bundle, leave out every package of it, with `--external:@node-ts/*`, and deploy them in `node_modules`. An ES module still needs the banner if it bundles any other CommonJS package that loads Node.js' modules.

Don't bundle `bus-core` while an adapter stays external. The adapter then loads a second copy of `bus-core` from `node_modules`, and `instanceof` is false between the two. The bus wouldn't recognise the adapter's `MessageNotSendable`, for example, and would retry a message that can never be sent.

## AWS Lambda

The [function for SQS](/transports/sqs-lambda#configuration) awaits `bus.initialize()` when the module loads, so bundle it as an ES module:

```sh
esbuild src/index.ts --bundle --platform=node --target=node24 \
  --format=esm --minify --keep-names --outfile=dist/index.mjs \
  --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
```

With a small handler, that's about 800 kB, or 230 kB zipped, including the AWS SDK. There are two ways to make it smaller:

- `--main-fields=module,main` bundles the AWS SDK's ES modules, of which esbuild can drop more: about 15% smaller. The bus then doesn't need the banner, but your other dependencies might.
- `--external:@aws-sdk/*` uses the SDK that the Lambda runtime includes: about a third of the size. It needs the banner, and AWS then chooses the SDK's version.

For CommonJS, await `initialize()` in the handler instead:

<<< @/snippets/sqs-lambda-commonjs.ts#handler

## NestJS

NestJS loads some packages only if the application uses them, and esbuild fails on those that aren't installed. Mark the ones you don't use as external:

```sh
--external:@nestjs/microservices --external:@nestjs/platform-express --external:@nestjs/websockets \
--external:class-transformer --external:class-validator
```

esbuild doesn't write the decorator metadata that NestJS injects constructor parameters by. Compile with `tsc` first and bundle its output, or name each dependency with `@Inject()`.

## See also

- [AWS Lambda (SQS)](/transports/sqs-lambda)
- [NestJS](/guide/nestjs)
- [Provisioning](/guide/provisioning), which a bundled service still needs at deploy time
