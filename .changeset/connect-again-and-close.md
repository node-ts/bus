---
'@node-ts/bus-core': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-redis': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-mongodb': minor
'@node-ts/bus-test': minor
'@node-ts/bus-nestjs': patch
---

A bus can connect again after a failure, be started while it's stopping, and be disposed when its broker or database doesn't answer (#430).

- After `initialize()`, `provision()` or `prune()` rejects because the broker can't be reached, calling it again connects again. Each attempt rejects with its own error, and a failed one leaves no connection open. Before, the RabbitMQ transport never settled and the Redis transport refused to connect a second time.
- The bus runs `initialize()`, `provision()`, `prune()`, `start()` and `stop()` one at a time, so calling two at once is safe. A `start()` during a `stop()` starts once the bus has stopped. Before, a RabbitMQ bus then received nothing, and the others never stopped.
- `dispose()` can be called in any state. It stops receiving, waits for your code that had begun by then (handlers, middleware and the work of a `transaction()`) for as long as it takes, and then gives the broker and database 25 seconds to answer. After that it closes the connections anyway, so the process can exit, and logs the messages it was still settling, which are delivered again. Before, a process whose broker stopped answering often never ended.
- `@node-ts/bus-rabbitmq`: messages that were received but not yet handled when the service queue was deleted are no longer lost when the bus stops. They're put back on the queue if it's there again, or else dead-lettered. The same goes for a queue that's lost when its node is removed from the cluster.
- `stop()` waits for the same things. If the broker or database doesn't answer in time, it logs an error and resolves with the bus still `stopping`. Before, it never settled.
- `@node-ts/bus-nestjs`: when the application shuts down and the broker doesn't answer, the bus is disposed once `stop()` gives up, so it no longer keeps the application open.
- `@node-ts/bus-test`: the new `transportConnectionTests` checks all of this for a transport, through a TCP proxy that it takes down and freezes. `UnreliableServer` is that proxy.
- `@node-ts/bus-core` exports `closeOrDestroy()`, for the `dispose()` of a transport or persistence.

**Breaking:**

- `Transport.dispose()` and `Persistence.dispose()` are passed `{ signal }`. Once it's aborted, which can be while other calls are in progress, they must destroy their connections.
- If `start()` rejects, the bus is stopped, so call `start()` again without calling `stop()` first, which now throws `InvalidBusState`.
- Every lifecycle method throws `InvalidOperation` after `dispose()`, and an `initialize()` in progress rejects with it.
- `dispose()` closes the persistence even if closing the transport fails, and then rejects.
