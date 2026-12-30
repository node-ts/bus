# A container

Class handlers of [@node-ts/bus](https://node-ts.github.io/bus) that get their dependencies from [inversify](https://inversify.io). `src/index.ts` connects the two with `withContainer()`, and `src/container.ts` binds the classes. It runs in memory, so it needs no Docker.

With Node.js 24 or later:

```sh
npm install
npm test
```

```sh [Service]
npm run dev
```

```text [Service]
Waiting for messages. Press Ctrl+C to stop.
Welcoming booking-1 to room-1
```

Press Ctrl+C in the Service terminal to stop it.

You don't need a container to use the bus: a handler that's a function gets its dependencies as arguments. [Dependency injection](https://node-ts.github.io/bus/guide/dependency-injection) compares the two, and covers other containers and a scope for each message.
