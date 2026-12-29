---
'@node-ts/bus-postgres': minor
'@node-ts/bus-rabbitmq': minor
---

When an adapter can't connect as the bus initializes or provisions, the error says which adapter it was, the host and port it tried, and the setting to check (#252). A wrong port used to give the same `ECONNREFUSED` for Postgres and RabbitMQ. It's now a `PostgresConnectionFailed` or `RabbitMqConnectionFailed`, with the driver's error as its `cause`. Its `code`, such as `ECONNREFUSED`, is kept.
