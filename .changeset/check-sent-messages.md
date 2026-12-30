---
'@node-ts/bus-cli': minor
'@node-ts/bus-core': minor
---

`bus provision` warns about messages that the code of a bus sends but that the bus wasn't told about, so it provisions no topic or exchange for them (#483). It names each one with the lines that send it. It reads the TypeScript source of the module it's given, when that's there, and only on a transport with a topic or exchange for each message. It passes over a send that could be of several messages rather than warn wrongly.

It does that once everything is provisioned, in a process of its own, and, except with `--strict`, not when less than 450 MB of memory is free. Without `--strict` it can't stop a deploy that worked before. `--no-sent-message-check` turns it off.

`bus provision --strict` provisions nothing and exits with 3 when it finds one, or with 1 when it can't check, such as without the source. `--entry` names the module's source when it isn't found. The `--json` report has them in `unknownSentMessages`.

In bus-core, `BusInstance.getProvisionedMessageNames()` returns the messages that `provision()` creates a topic or exchange for.
