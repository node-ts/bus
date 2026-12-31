---
'@node-ts/bus-mysql': patch
---

On MariaDB, a pool with `unique_checks` and `foreign_key_checks` both off no longer has the first message recorded in an empty inbox lock the whole table until it's handled (#523). The same goes for the tables of stored messages and workflow state.
