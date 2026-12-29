---
title: Loggers
description: See what the bus is doing with the default debug logger, or send its logs to your own logger.
---

# Loggers

The bus logs what it does: the messages it sends and receives, the handlers it runs, and errors. This page covers the default logger and how to see its output.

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

Each bus has its own default logger, so two buses in one process log independently. To change the format or send logs elsewhere, use a [custom logger](/guide/loggers/custom-loggers).

## See also

- [Custom loggers](/guide/loggers/custom-loggers)
- [Middleware](/guide/middleware#adding-context-to-logs), to add a message's context to its logs
