---
'@node-ts/bus-cli': minor
'@node-ts/bus-core': minor
---

`bus provision` warns about messages that a bus' code sends but that the bus wasn't told about, so they'd have no topic or exchange (#483). It names each one with the lines that send it. It reads the TypeScript source of the module it's given, when that's there, and only on a transport with a topic or exchange for each message. It passes over a send that could be of several messages rather than warn wrongly.

`bus provision --strict` provisions nothing and exits with 3 when it finds one, or with 1 when it can't check, such as without the source. `--source` names the module's source when it isn't found. The `--json` report has them in `unknownSentMessages`.

In bus-core, `BusInstance.getProvisionedMessageNames()` returns the messages that `provision()` creates a topic or exchange for.
