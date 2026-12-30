---
'@node-ts/bus-core': patch
---

The default logger prints the error that a handler threw, with its stack, when a message fails and is retried. It used to print `[Object]`, and only the stack of the bus' own error (#252).
