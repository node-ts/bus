# @node-ts/bus-mysql

## 2.4.0

### Minor Changes

- 89295c7: Store sagas, delayed messages, recurring messages and the transactional outbox in MySQL 8.4 or MariaDB 10.11, or a later version of either (#519). Handlers write their own data in the outbox's transaction with `mysqlTransaction(ctx)`. See [MySQL and MariaDB](https://node-ts.github.io/bus/persistence/mysql).
- 338f264: Store workflows that are started by a key (#518). Their keys are in a table of their own, `bus_instance_keys`, which `bus provision` creates. The tables of workflows that are in use stay as they are. [Workflow keys](https://node-ts.github.io/bus/persistence/mysql#workflow-keys) has the details, and how to free a key.
