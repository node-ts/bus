# my-service

A service on [@node-ts/bus](https://node-ts.github.io/bus), with {{transport}} as its transport and {{persistence}} as its persistence. It reserves hotel rooms, until you replace that with your own messages. When you do, change or delete `send-sample.ts` too, which `npm run send` runs.

## Run it

With Node.js 24 or later, and Docker running:

```sh
npm install
docker compose up -d --wait {{services}}
npm run provision
npm run dev
```

Then ask it for a room, in another terminal:

```sh
npm run send
```

It reserves the room, and releases it 10 seconds later, since nobody paid. Press Ctrl+C once to stop it. It finishes what it's doing first, which can take 10 seconds.

- **After you change the code**, run `npm run dev` again.
- **After you add a message, handler or workflow**, run `npm run provision` first. It creates the queues and tables, and the service itself never does.{{develop}}
- **To see what the bus does**, run `DEBUG='@node-ts/*' npm run dev`.
- **If a port is taken**, change it in both `compose.yaml` and `.env`.

`npm test` runs the tests, without Docker. `docker compose up --build` runs everything in containers instead, the service included, and `npm run send` works with that too. `docker compose down --volumes` removes them and their data. Docker Compose doesn't read `.env.local`, so what's only there doesn't reach the containers.

With pnpm or yarn, change the `Dockerfile` to copy its lockfile instead of `package-lock.json`, and install with it instead of `npm ci`.

## What's in it

| File in `src`             | What it does                                                     |
| ------------------------- | ---------------------------------------------------------------- |
| `messages.ts`             | The messages: the `ReserveRoom` command and `RoomReserved` event |
| `reserve-room-handler.ts` | Handles the command, and publishes the event                     |
| `reservation-workflow.ts` | Starts on the event, and releases the room after a timeout       |
| `bus.ts`                  | Puts these together with `transport.ts` and `persistence.ts`     |
| `env.ts`                  | Reads settings from the environment, `.env.local` or `.env`      |
| `index.ts`                | Runs the service                                                 |
| `send-sample.ts`          | Sends the command, for `npm run send`                            |

## What next

- Let guests pay: add a `RoomPaid` event, and [handle it in the workflow](https://node-ts.github.io/bus/guide/workflows/handling) before the timeout.
- Save your own data [in the handler's transaction](https://node-ts.github.io/bus/guide/outbox#writing-your-own-data-in-the-transaction), so that a message that's tried again doesn't save it twice.
- Messages are sent as JSON. One with a `Date` or a class needs [message types](https://node-ts.github.io/bus/guide/serializers), and doesn't compile without them.
- [Failed messages](https://node-ts.github.io/bus/guide/recoverability) are tried 10 times, then moved to the dead letter queue.

## Deploy it

Build the `Dockerfile`, and set the variables that `transport.ts` and `persistence.ts` read. `.env` isn't in the image. Give the container 30 seconds to stop, as `compose.yaml` does. If your platform probes its containers, [add a health check](https://node-ts.github.io/bus/guide/health-checks).

{{deploy}}

Before each new version starts, [provision](https://node-ts.github.io/bus/guide/provisioning) with credentials that can create queues and tables. `docker build --target build .` makes an image that can, with the `command` of `provision` in `compose.yaml`.
