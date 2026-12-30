---
'@node-ts/bus-postgres': patch
'@node-ts/bus-rabbitmq': patch
---

When an adapter can't connect as the bus initializes or provisions, the error's message starts with which adapter it was, the host and port it tried, and the setting to check, such as ``RabbitMqTransport can't connect to RabbitMQ at localhost:5672. Check its `connectionString` setting: connect ECONNREFUSED 127.0.0.1:5672`` (#252). A wrong port used to give the same message for both. It also covers a wrong virtual host, and a password with a character that has to be percent-encoded. It's still the driver's own error, with the same class, `code` and other properties, and now a `help`. The error for an invalid URL no longer has the URL, and so the password, in its `input`.
