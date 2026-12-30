---
title: Logging
description: See what the bus is doing with the default debug logger, or send its logs to your own logger.
---

# Logging

The bus logs what it does: the messages it sends and receives, the handlers it runs, and errors. This page covers the default logger, and sending the logs to your own.

Every log comes from a namespace that starts with `@node-ts/`, such as `@node-ts/bus-core:service-bus`. To see all of them, set the `DEBUG` environment variable:

```sh
DEBUG='@node-ts/*' node dist/index.js
```

It takes the same patterns as the [debug](https://www.npmjs.com/package/debug) package: separate several with commas or spaces, use `*` as a wildcard, and exclude a namespace with `-`. This shows everything but the SQS transport's logs:

```sh
DEBUG='@node-ts/*,-@node-ts/bus-sqs:*' node dist/index.js
```

Logs are written to stderr, each with the time and its namespace. Warnings, errors and fatal errors are written there even without `DEBUG`, so failures such as errors thrown by handlers are visible.

No log, at any level, holds a message's body or attributes, or a workflow's state. The bus logs a message's name, its [`messageId`](/guide/message-attributes/message-id), how many attempts failed and the error. The errors your handlers throw are logged as they are, so don't put sensitive data in them.

Each bus has its own default logger, so two buses in one process log independently. To change the format or send logs elsewhere, use [your own logger](#using-your-own-logger).

## Using your own logger

Write an adapter that implements the `Logger` interface from `@node-ts/bus-core`, and give the bus a factory that creates it. This one is for [winston](https://www.npmjs.com/package/winston); other loggers such as pino work the same way.

`Logger` has a method for each level, `trace`, `debug`, `info`, `warn`, `error` and `fatal`, each called with a message and an optional object of context:

<<< @/snippets/custom-loggers.ts#winston

Pass a factory to `withLogger()`. It's called with the name of each component that logs, so the adapter can include it:

<<< @/snippets/custom-loggers.ts#configure

Transports and persistence adapters get their loggers from the same factory, so they log through your logger too.

A logger that throws doesn't stop the bus handling messages. The bus logs the message again with a copy of the context that JSON can write, and your logger's error in `loggingError`. If that throws too, the log is lost, and the bus warns about it once on the console.

## See also

- [Wide events](/guide/wide-events), to log one record with everything about each message
- [Middleware](/guide/middleware#adding-context-to-logs), to add a message's context to its logs
- [`Logger`](/api/bus-core/interfaces/Logger) in the API reference
