# my-service

A service on [@node-ts/bus](https://node-ts.github.io/bus), with {{transport}} as its transport and {{persistence}} as its persistence. It reserves hotel rooms, until you replace that with your own messages.

## Run it

With Node.js 24 or later, and Docker running:

```sh
npm install
docker compose up -d --wait {{services}}
npm run provision
npm run dev
```

It reserves a room, and releases it 10 seconds later, since nobody paid. Press Ctrl+C to stop it.

- **After you change the code**, run `npm run dev` again.
- **After you add a message, handler or workflow**, run `npm run provision` first. It creates the queues and tables, and the service itself never does.
- **To see what the bus does**, run `DEBUG='@node-ts/*' npm run dev`.
- **If a port is taken**, change it in both `compose.yaml` and `.env`.

`npm test` runs the tests, without Docker. `docker compose up --build` runs everything in containers instead, the service included. `docker compose down` removes them.

## What's in it

| File in `src`             | What it does                                                     |
| ------------------------- | ---------------------------------------------------------------- |
| `messages.ts`             | The messages: the `ReserveRoom` command and `RoomReserved` event |
| `reserve-room-handler.ts` | Handles the command, and publishes the event                     |
| `reservation-workflow.ts` | Starts on the event, and releases the room after a timeout       |
| `bus.ts`                  | Puts these together with `transport.ts` and `persistence.ts`     |
| `env.ts`                  | Reads settings from `.env` or the environment                    |
| `index.ts`                | Runs the service                                                 |

## What next

- Let guests pay: add a `RoomPaid` event, and [handle it in the workflow](https://node-ts.github.io/bus/guide/workflows/handling) before the timeout.
- Messages are sent as JSON. One with a `Date` or a class needs [message types](https://node-ts.github.io/bus/guide/serializers), and doesn't compile without them.
- [Failed messages](https://node-ts.github.io/bus/guide/recoverability) are tried 10 times, then moved to the dead letter queue.

To deploy, build the `Dockerfile`, and give the container its own values for the variables in `.env`. Before each new version starts, [provision](https://node-ts.github.io/bus/guide/provisioning) with credentials that can create queues and tables.
