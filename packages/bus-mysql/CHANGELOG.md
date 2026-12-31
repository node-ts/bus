# @node-ts/bus-mysql

## 2.5.0

### Minor Changes

- 2e6adfa: **Breaking:** a `begin`, `commit` or `rollback` that `mysqlTransaction(ctx)` refuses now fails the message even if the handler catches the error (#494). Until now the transaction went on, so a handler that caught the error of its own `rollback` had committed what it meant to undo. Nothing more runs in the transaction, nothing it wrote or sent is kept, and the message fails with `TransactionStatementRefused`. The same goes for the work of `bus.transaction()`. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md#changes-since-20).

### Patch Changes

- d866575: On MariaDB, a pool with `unique_checks` and `foreign_key_checks` both off no longer has the first message recorded in an empty inbox lock the whole table until it's handled (#523). The same goes for the tables of stored messages and workflow state.
- Updated dependencies [7928a89]
  - @node-ts/bus-messages@2.5.0

## 2.4.0

### Minor Changes

- 89295c7: Store sagas, delayed messages, recurring messages and the transactional outbox in MySQL 8.4 or MariaDB 10.11, or a later version of either (#519). Handlers write their own data in the outbox's transaction with `mysqlTransaction(ctx)`. See [MySQL and MariaDB](https://node-ts.github.io/bus/persistence/mysql).
- 338f264: Store workflows that are started by a key (#518). Their keys are in a table of their own, `bus_instance_keys`, which `bus provision` creates. The tables of workflows that are in use stay as they are. [Workflow keys](https://node-ts.github.io/bus/persistence/mysql#workflow-keys) has the details, and how to free a key.
