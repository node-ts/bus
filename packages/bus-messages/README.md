# @node-ts/bus-messages

The messages of [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. It declares commands, events and their attributes, so depend on it wherever your services define the messages they share.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-messages)](https://www.npmjs.com/package/@node-ts/bus-messages)

**[Documentation](https://node-ts.github.io/bus/guide/messages)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-messages/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-messages
```

## Usage

A command is an instruction, sent to one handler, and an event is something that happened, published to every subscriber. Declare them with `defineCommand` and `defineEvent`, by a unique name, which the bus routes them by, and the type of their fields:

<!-- <<< @/snippets/messages/reserve-room.ts -->

```ts
import { defineCommand, defineEvent, MessageOf } from '@node-ts/bus-messages'

export const ReserveRoom = defineCommand('reservations/reserve-room')<{
  roomId: string
  bookingId: string
}>()
export type ReserveRoom = MessageOf<typeof ReserveRoom>

export const RoomReserved = defineEvent('reservations/room-reserved')<{
  roomId: string
  bookingId: string
}>()
export type RoomReserved = MessageOf<typeof RoomReserved>
```

Each returns a function that creates the message, such as `ReserveRoom({ roomId, bookingId })`. For its type, such as in a class handler, add `export type ReserveRoom = MessageOf<typeof ReserveRoom>`.

A message that needs methods of its own can be [a class](https://node-ts.github.io/bus/guide/messages#as-a-class) instead.

## Learn more

- [Messages and handlers](https://node-ts.github.io/bus/guide/messages)
- [Message attributes](https://node-ts.github.io/bus/guide/message-attributes)
- [Generating message types](https://node-ts.github.io/bus/guide/serializers/message-types), to restore Dates and classes in messages
