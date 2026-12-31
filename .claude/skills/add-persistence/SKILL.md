---
name: add-persistence
description: Scaffold a new @node-ts/bus workflow persistence adapter package (e.g. MySQL, DynamoDB, Redis) that implements the bus-core Persistence interface. Use when asked to add or create a new persistence/database/storage adapter for workflow state in this repo.
---

# Add a persistence package

Start from the skeleton in `docs/snippets/persistence/my-persistence.ts`, which stores workflow state only, and use `packages/bus-postgres` (its `postgres-persistence*.ts` files; the rest is a transport) as the template for the package and the optional parts. Before writing code, read `packages/bus-core/src/workflow/persistence/persistence.ts`, the contract, `packages/bus-core/CLAUDE.md`, for how the bus uses it, and `packages/bus-postgres/CLAUDE.md`. Follow the Conventions section of the root `CLAUDE.md`.

## 1. Package skeleton — `packages/bus-<name>/`

- `package.json`, copied from bus-postgres and changed:
  - `name` `@node-ts/bus-<name>`, `version` `0.0.0` (the first release's changeset raises it), plus `description`.
  - Keep `type`, `main`, `types`, `exports` and `files` as they are: `exports` points `import` at `dist/index.mjs` and `require` at `dist/index.js`. Keep `publishConfig.access: public`.
  - scripts: `clean`, `build`, `build:watch`.
  - `dependencies`: the driver, `@node-ts/bus-messages: workspace:^`, `tslib`.
  - `devDependencies`: `@node-ts/bus-core: workspace:^`, `@node-ts/bus-test: workspace:^`.
  - `peerDependencies`: `@node-ts/bus-core`, with the range the other adapters have.
- `tsconfig.json`: copy it from bus-postgres, which excludes specs, integration tests and `test/` from the build. Then run `pnpm i`.
- `src/index.mts`, copied as is. It is the ESM entry and re-exports the CJS build, so `import` and `require` share one module instance. The copied `tsconfig.json` already includes it. After `pnpm build`, run `pnpm check:packages` to lint the packed package.

## 2. Configuration — `src/<name>-configuration.ts`

An interface with JSDoc on every field. The README repeats these docs.

## 3. Persistence — `src/<name>-persistence.ts`

`export class <Name>Persistence implements Persistence`. The constructor takes the configuration and an optional pre-built client or pool for tests.

- `prepare({ loggerFactory })`: create the logger with `loggerFactory('@node-ts/bus-persistence:<name>-persistence')` (existing persistence packages use this shared prefix).
- `provision?({ workflows, dryRun })` (deploy time, `bus provision`, or `withAutoProvision()`; see `docs/guide/provisioning.md`): returns a `ProvisioningPlan` (`adapter`, `resources` of `{ type, name, properties? }` with kebab `<database>-<kind>` types, and `runtimePermissions` in the database's native form). Unless `dryRun`, connect and:
  - Create one table or collection per workflow state (`workflows[].workflowStateType`), named from `new workflowStateType().$name`, normalised the same way as bus-postgres.
  - Index `(id, version)`, plus each of `workflows[].lookupFields`, which has no duplicates.
  - Create the outgoing messages storage if it stores outgoing messages.
  - Running it more than once, and from several processes at once, must be safe.
  - Don't drop indexes it didn't create.
- `initialize?({ workflows, verifyResources })` and `dispose?({ signal })`: open and close connections. Once `signal` is aborted, `dispose()` must destroy them, even while other calls wait (`closeOrDestroy()` from bus-core). `initialize()` creates nothing: when `verifyResources` is set, check with read-only calls that everything `provision()` creates exists and throw `ResourcesNotProvisioned('<Name>Persistence', missing)` naming each missing resource (`bus-postgres`'s `findMissingResources`).
- `connectionHealth?()`: what `bus.health()` goes by: the driver's own monitoring (bus-mongodb's `primary-state.ts`). If the driver has none, leave it out, as bus-postgres does: the bus goes by its claims of stored messages. It never queries, waits or throws, and returns no host, user or text of an error. Import only the type `ConnectionHealth`.
- `getWorkflowState({ workflowStateType, field, value, includeCompleted })`:
  - Return every state of the type whose `field` has the `value`. The bus runs the lookup, and only queries with a string, number or boolean. Match the type too: `5` must not find `'5'`, nor a list that contains it. `workflowStateRoundTripTests` checks this.
  - Return only `$status === 'running'` unless `includeCompleted` is true.
  - Return the stored state as it was saved. Don't convert it with a serializer: the bus restores its classes with its own serializer and message types, so one persistence can be shared by several buses.
  - Always bind values as parameters. Validate or escape `field` before putting it in a query.
- `saveWorkflowState(state)`: the state is already plain JSON values, so store it as it is (e.g. `JSON.stringify`).
  - When `$version === 0`, insert.
  - Otherwise, update conditionally on `id` and the old `version`.
  - Store `$version + 1`.
  - If nothing matched, throw bus-core's `WorkflowStateVersionConflict`, so the message is retried with the latest state.
- `insertWorkflowState?(state, { key, replaceCompleted })`, for workflows that are started by a key:
  - Insert as `saveWorkflowState` does, with the key in a column or field of its own, next to the state. States saved without a key have none.
  - `saveWorkflowState` has to keep the key when it updates a state, so never replace the whole row or document.
  - Bound the wait for a key that an open transaction holds to about a second, only for this insert, and without leaving a changed setting on a pooled connection. Then throw `WorkflowKeyHeld`, which the bus tries again without dead-lettering. Throw it only for an open transaction, never for a saved state.
  - Declare it and `saveWorkflowState` as methods of the class, not as properties, here and on the transaction. The bus can then tell when a subclass overrides only one of them.
  - A unique index that leaves those out keeps it unique. Create the column and index in `provision()`, and check them in `initialize()` (that it's unique, finished, and which rows it covers, not only its name), only where `workflows[].hasKey`. The plan and statements for a workflow without a key must stay as they are.
  - Throw bus-core's `WorkflowKeyConflict` when another state has the key. Don't let a driver error out that quotes the key, and don't log it.
  - With `replaceCompleted`, a completed holder gives up the key, and a running one doesn't. On SQL, insert first, and free the key of a completed state only if that conflicts, then insert once more: MySQL locks the gap where a missing key would be, so looking first deadlocks starts for different keys. There, a duplicate in a unique index that isn't the primary key also locks the keys next to it until the transaction ends, so bus-mysql has a table with the key as its primary key. MongoDB frees it first, since a failed insert aborts the transaction.
  - Put it on the transactions of `beginTransaction()` too. A bus with keys and `withOutbox()` checks that at startup.
- `readonly durable = true` for a database that survives a restart.
- `storeOutgoingMessages`, `claimDueOutgoingMessages`, `deleteOutgoingMessages` and `releaseOutgoingMessages` (delayed delivery, see `docs/guide/delayed-delivery.md`):
  - Create the table or collection in `provision()`, with an index on the kind and an "available at" field (Postgres: a partial index for replies and one for the rest; MongoDB: `{ kind: 1, availableAt: 1 }`), so a claim never reads through messages of the other kind. "Available at" is the due time (or, with a `leaseMs`, the store's clock plus `leaseMs` if that's later) when stored, and the end of the lease once claimed.
  - Storing an `id` that's already stored keeps the stored message (`on conflict do nothing`, `$setOnInsert`), and returns the skipped ids.
  - Claim atomically with the database's clock (or the `now` option): rows of the kind asked for (`replies: true` for replies only, `false` for sends and publishes only) available by then, up to `limit`, adding one to `attempts` and leasing for `leaseMs * attempts`, capped at `maxLeaseMs`; never delete in a claim (Postgres: `for update skip locked`; MongoDB: one `findOneAndUpdate` per message).
  - Release takes `{ id, attempts }` claims, and only where `attempts` still match puts `available_at` back to the due time and takes one off `attempts`.
  - Return every field as it was stored, with `dueAt` as a `Date` and the new `attempts`, ordered by `dueAt`.
- `recordRefusedOutgoingMessages`, `listParkedOutgoingMessages`, `replayParkedOutgoingMessages` and `removeParkedOutgoingMessages` (parking, see `docs/persistence/custom.md`): all four or none.
  - Park by moving "available at" to the latest time the database has, so the claim query doesn't change, and keep the refusals and error in a field of its own.
  - Record only where `attempts` match and the message isn't parked. A replay keeps `attempts`.
  - Don't wait for rows others have locked (Postgres: `skip locked`), which can deadlock.
  - `scheduledMessageRoundTripTests` checks them when they exist, and only leaves a todo when they don't. Test at least one in the adapter's own tests, so that losing them fails.
  - If the database runs an update for each message, wait for them all before rejecting, so that the bus can read which were parked.
- `beginTransaction()` (the transactional outbox, `withOutbox()`, see `docs/guide/outbox.md`), returning a `PersistenceTransaction` class of its own that isn't exported (like bus-postgres' `PostgresPersistenceTransaction`):
  - `getWorkflowState`, `saveWorkflowState` and `storeOutgoingMessages` run in the transaction, with the same semantics as the persistence's own (share the query code, taking the session or client as an argument). Handlers share it, so accept calls while another runs.
  - `recordIncomingMessage(endpoint, messageId)` is the inbox: insert into a store keyed by `(endpoint, messageId)` with the record time, returning `false` for a duplicate without failing the transaction (Postgres: `insert ... on conflict do nothing`, `rowCount === 1`). A record held by another open transaction must block until it ends, then count as a duplicate only if that transaction committed. Begin transactions at read committed (Postgres: `begin isolation level read committed`), since stricter levels fail the waiting copy with a serialization error. Create the inbox store and its record-time index in `provision()`, list them in the plan with their runtime grants, and check them in `initialize()`'s verification. Implement `removeIncomingMessagesBefore(date, limit)` on the persistence too: one short batch of at most `limit` outside the transaction, returning how many it removed, and 0 when the store doesn't exist; `withOutbox()` needs both.
  - `commit()` and `rollback()` both end it and release the connection or session, even when they throw. Every call after that throws `TransactionNotActive` from bus-core.
  - `commit()` must throw (`TransactionRolledBack`) when the database rolled back instead of committing.
  - Export an accessor like `postgresTransaction(ctx: Pick<HandlerContext, 'transaction'>)` that checks `ctx.transaction` is an instance of the class and returns a client limited to running queries that checks the transaction is still active on each call, throwing `TransactionNotActive` with the matching `reason` otherwise, and a test helper like `postgresTestTransaction(fakeClient)` for unit tests (design principle 5).

## 4. Errors and exports

- `src/index.ts` exports the configuration, the persistence class and any errors of its own, which go in `src/error/`, following the root error convention.

## 5. Tests

- Copy `packages/bus-postgres/test/` (the `TestWorkflowState`, `TestCommand`, `RunTask`, `TaskRan` and `TestWorkflow` fixtures plus `index.ts`), renaming the `$name`s to `@node-ts/bus-<name>/...`. Copy bus-postgres' `generate:message-types`/`check:message-types` scripts and its `@node-ts/bus-cli` devDependency, and run the script, since the tests give their buses message types with `withMessageTypes()`. Export the generated file from `test/index.ts`.
- `src/<name>-persistence.integration.ts`, mirroring `postgres-persistence.integration.ts`:
  - Start with a top-level `configuration` constant.
  - In `beforeAll`: `Bus.configure().withLogger(() => Mock.ofType<Logger>().object).withMessageTypes(messageTypes).withPersistence(sut).withWorkflow(TestWorkflow).withAutoProvision().build()`, then `initialize()` and `start()`.
  - Test that `initialize()` without provisioning throws `ResourcesNotProvisioned` naming what's missing, and that a dry run creates nothing.
  - In nested `when` blocks, assert that:
    - the storage was created
    - an insert gives `$version` 1
    - a lookup by `property1` works
    - an update gives `$version` 2
    - saving with a stale version throws `WorkflowStateVersionConflict`
  - Assert by querying the database directly.
  - In `afterAll`, drop what the test created and `dispose()` the bus.
  - At the end of the top-level `describe`, call `workflowStateRoundTripTests(new <Name>Persistence(configuration))` from `@node-ts/bus-test`, with an instance of its own, to check workflow state with Dates and nested classes survives the round trip.
  - Call `workflowKeyTests(...)` with a function that creates a persistence for a store (`bus-postgres/src/postgres-workflow-key.integration.ts`), and test adding a key to a workflow that has rows, an index of the wrong kind, rows that share a key already (`WorkflowKeysDuplicated`), and that a plan without keys doesn't change. Pass `holdIndexBuild` if the database shows an index that isn't finished.
  - Then call `scheduledMessageRoundTripTests(...)` with an instance on its own schema or database (the test's own running bus would otherwise send the suite's messages), and drop it in `afterAll`.
  - If it implements `beginTransaction()`, call `outboxTests(...)` and `inboxTests(...)` the same way, and `recurringMessageTests(...)` with a function that creates a persistence for a store (`bus-postgres/src/postgres-schedules.integration.ts`), and test the accessor writing business data in a handler's transaction (`bus-postgres/src/postgres-transaction.integration.ts`).

- `src/<name>-persistence-connection.integration.ts`, like bus-postgres', if it stores outgoing messages: `persistenceConnectionTests({ host, port }, address => new <Name>Persistence(…), confidential)`, which stops and freezes the database behind a proxy.

## 6. Docs and wiring

- A docs page, `docs/persistence/<name>.md`, laid out like `docs/persistence/postgres.md`, with its snippet in `docs/snippets/<name>.ts`, a sidebar entry in `docs/.vitepress/config.mts` and a card in `docs/persistence.md`.
- `README.md`, following the Package READMEs template in `docs/README.md` (like bus-postgres'): install line with the `@node-ts/bus-core` peer, a Usage block synced from the docs snippet with a `<!-- <<< @/snippets/<name>.ts -->` marker (`pnpm docs:sync-readmes`), a Configuration table matching the configuration interface, and Learn more links to the docs page. No Development section: local infra goes in `docker-compose.yml`.
- List the package in the root `README.md` `## Components`, and add a `minor` changeset for it.
- Add `packages/bus-<name>/CLAUDE.md`, and add the infra line to the root `CLAUDE.md`.

## 7. Verify

```sh
pnpm build
pnpm exec dotenv -e test.env -- jest packages/bus-<name>
pnpm format:check
pnpm docs:typecheck && pnpm docs:build && pnpm docs:check-readmes
```

If the database isn't available locally, tell the user rather than skipping the integration test.
