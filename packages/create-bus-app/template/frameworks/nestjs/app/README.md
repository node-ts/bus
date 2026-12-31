# my-service

A [NestJS](https://nestjs.com) service on [@node-ts/bus](https://node-ts.github.io/bus/guide/nestjs), with {{transport}} as its transport and {{persistence}} as its persistence. It reserves hotel rooms, until you replace that with your own messages.

## Run it

With Node.js 24.15 or later, and Docker running:

```sh
npm install
docker compose up -d --wait {{services}}
npm run provision
npm run start:dev
```

Then ask it for a room, in another terminal:

```sh
curl -X POST http://localhost:3000/rooms/room-1/reservations
```

It logs that it reserved the room, and releases it 10 seconds later, since nobody paid. Press Ctrl+C once to stop it. It finishes what it's doing first, which can take 10 seconds.

- **After you change the code**, it restarts by itself, once it has finished what it's doing.
- **After you add a message, handler or workflow**, it stops with `ResourcesNotProvisioned`. Run `npm run provision`, then type `rs` and Enter where it runs, to restart it. That creates the queues and tables, and the service itself never does.{{develop}}
- **To see what the bus does**, add `'debug'` to the `logger` levels in `main.ts`.
- **If a port is taken**, change it in both `compose.yaml` and `.env`. In `compose.yaml`, that's the first of its two port numbers. The service's own, 3000, is `PORT` in `.env`.

`npm test` runs the tests, without Docker. `docker compose up --build` runs everything in containers instead, the service included, so stop the one that `npm run start:dev` runs first. `docker compose down --volumes` removes them and their data. Docker Compose doesn't read `.env.local`, so what's only there doesn't reach the containers.

With pnpm or yarn, change the `Dockerfile` to copy its lockfile instead of `package-lock.json`, and install with it instead of `npm ci`.

## What's in it

| File in `src`                             | What it does                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `messages.ts`                             | The messages: the `ReserveRoom` command and `RoomReserved` event                                  |
| `reservations/reservations.controller.ts` | Sends the command when it's asked for a room                                                      |
| `reservations/reserve-room.handler.ts`    | Handles the command, and publishes the event                                                      |
| `reservations/reservation.workflow.ts`    | Starts on the event, and releases the room after a timeout                                        |
| `reservations/reservations.module.ts`     | Registers these                                                                                   |
| `health.controller.ts`                    | Answers `/health/live` and `/health/ready`                                                        |
| `app.module.ts`                           | Reads the settings from the environment, `.env.local` or `.env`, and configures the bus with them |
| `transport.ts`, `persistence.ts`          | Create the bus' transport and persistence, with those settings                                    |
| `main.ts`                                 | Runs the service, and the bus with it                                                             |
| `provision-bus.ts`                        | Gives `npm run provision` the bus, without running the service                                    |

## What next

- Let guests pay: add a `RoomPaid` event, and [handle it in the workflow](https://node-ts.github.io/bus/guide/workflows/handling) before the timeout.
- The handler is a class, and can inject any provider. The workflow is made of functions, and so can handlers be. Those that need a provider are registered with [`BusModule.forFeatureAsync()`](https://node-ts.github.io/bus/guide/nestjs#handlers-and-workflows).
- Save your own data [in the handler's transaction](https://node-ts.github.io/bus/guide/outbox#writing-your-own-data-in-the-transaction), so that a message that's tried again doesn't save it twice.
- Messages are sent as JSON. One with a `Date` or a class needs [message types](https://node-ts.github.io/bus/guide/nestjs#messages-that-need-generated-types), and doesn't compile without them.
- [Failed messages](https://node-ts.github.io/bus/guide/recoverability) are tried 10 times, then moved to the dead letter queue.

## Deploy it

Build the `Dockerfile`, and set the variables that `transport.ts` and `persistence.ts` read. `.env` isn't in the image. The service listens on port 3000, or on `PORT` if you set it. Give the container 30 seconds to stop, as `compose.yaml` does. Point your platform's [health probes](https://node-ts.github.io/bus/guide/health-checks) at `/health/live` and `/health/ready`.

{{deploy}}

Before each new version starts, [provision](https://node-ts.github.io/bus/guide/provisioning) with credentials that can create queues and tables. `docker build --target build .` makes an image that can, with the `command` of `provision` in `compose.yaml`.
