---
'@node-ts/create-bus-app': minor
---

`npm create @node-ts/bus-app` can create a NestJS application: choose NestJS when it asks for a framework, or pass `--framework nestjs`. Without `--framework`, a command that gives the directory, transport and persistence creates the same plain TypeScript service as before.

A service on Redis now lists `redis` in its `package.json`, with either framework, so that it works when installed with yarn.
