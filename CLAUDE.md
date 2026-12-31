# CLAUDE.md

Guidance for Claude Code (claude.ai/code) in this repository.

`@node-ts/bus` is a pnpm monorepo for a TypeScript service bus: message handlers, workflows (sagas), retries, and pluggable transports and persistence. It needs Node.js 24 or later. Consumer docs are at https://node-ts.github.io/bus, built from `docs/`.

**Read `packages/<pkg>/CLAUDE.md` before you change or explain a package.** It's only loaded by itself once you read a file there. For how the bus works (message flow, outbox, delayed delivery, replies, provisioning, workflows), or before changing an adapter contract, read [packages/bus-core/CLAUDE.md](./packages/bus-core/CLAUDE.md).

## Commands

Use pnpm (12.10.0) and Node 24.11.1 (`.nvmrc`), as CI does. A new dependency with a build script fails the install until it's in `allowBuilds` in `pnpm-workspace.yaml`.

```sh
pnpm i
pnpm build                 # tsc in every package, to dist/
pnpm format                # CI runs `pnpm format:check`
pnpm lint                  # after build
pnpm check:packages        # after build: publint, attw, ESM and CJS entries match, and exactOptionalPropertyTypes
pnpm check:bundles         # after build: esbuild bundles of the packages run, as ESM and CJS
pnpm check:message-types   # after build: fails if a message-types.generated.ts is out of date
pnpm check:created-apps    # after build: what create-bus-app creates compiles, and its tests pass
pnpm check:examples        # after build: follows the tutorial and the examples' READMEs, in Docker
pnpm bench                 # after build, on the infra below: docs/guide/benchmarks.md. --against <folder> compares two checkouts
pnpm test:unit             # *.spec.ts
pnpm test:integration      # *.integration.ts, needs the infra below

# One file or test. Always go through dotenv, so test.env is loaded
pnpm exec dotenv -e test.env -- jest packages/bus-sqs/src/sqs-transport.spec.ts -t "some test name"
```

- **Build before testing across packages.** Packages import each other's `dist`, so a change in bus-core isn't seen by the others, or by their lint, until `pnpm build`.
- **Infra:** `docker compose up -d --wait` starts LocalStack, RabbitMQ, Postgres, MySQL, MariaDB, MongoDB (a replica set), Redis, Valkey, NATS and the Pub/Sub emulator. The Service Bus emulator needs `docker compose --profile azure-service-bus up -d` and about 2 GB. Tests default to the compose ports; `test.env` lists the env vars that override them (`LOCALSTACK_ENDPOINT`, `RABBITMQ_URL`, `POSTGRES_URL`, `MYSQL_URL`, `MONGODB_URL`, `REDIS_URL`, `NATS_URL`, `PUBSUB_EMULATOR_HOST`, `SERVICE_BUS_EMULATOR_*`). CI (`.circleci/config.yml`) runs them all, bus-redis' on Valkey too, and bus-nats' on the oldest NATS too.
- The bus' own console warnings and errors are hidden in tests; `BUS_TEST_LOGS=true` shows them. Don't leave `console.log` in tests.
- Prettier runs on files changed with Edit or Write, and lint-staged runs Prettier and ESLint on commit.
- Await or `.catch` every promise. Use `void` only for deliberate fire-and-forget, with a comment saying why. Prefix unused parameters with `_`.

## Packages

- `bus-messages`: `Message`, `Command`, `Event`, `MessageAttributes`, `defineCommand`/`defineEvent` and message types.
- `bus-core`: the bus, workflows, the `Transport`, `Persistence`, `Serializer` and `Receiver` interfaces, and in-memory defaults.
- `bus-sqs`: SNS topics fanned out to SQS queues. `bus-sqs-lambda`: a `Receiver` for Lambda SQS events.
- `bus-rabbitmq`: a RabbitMQ transport.
- `bus-azure-service-bus`: a topic per message, forwarded into each service's queue.
- `bus-google-pubsub`: a topic per message, with a subscription for each service.
- `bus-redis`: a Redis Stream per queue, on Redis or Valkey.
- `bus-nats`: NATS JetStream streams, with a durable consumer per service.
- `bus-postgres`: a persistence, and `PostgresTransport`, which needs no broker.
- `bus-mysql`: a persistence for MySQL and MariaDB.
- `bus-mongodb`: a persistence.
- `bus-opentelemetry`: tracing and metrics middleware.
- `bus-nestjs`: `BusModule` for NestJS.
- `ddd`: aggregates saved in a transaction of the application's own, or with their events published on the bus, for domain-driven design. Neither needs the other, and it has versions of its own.
- `bus-cli`: `bus provision`, `bus prune`, `bus failed` and `bus generate-message-types`.
- `create-bus-app`: `npm create @node-ts/bus-app`, which creates a service from its template.
- `examples/` holds projects that run with the packages from npm. They aren't in the pnpm workspace.
- `bus-test`: the conformance suites every adapter runs: `transportTests`, `transportConnectionTests` and `transportLeaseTests`, `messageTopicTests` for transports with `hasMessageTopics`, and for persistence `workflowStateRoundTripTests`, `scheduledMessageRoundTripTests`, `outboxTests`, `inboxTests`, `recurringMessageTests`, `workflowKeyTests` and `persistenceConnectionTests`.

The `add-transport` and `add-persistence` skills in `.claude/skills/` scaffold an adapter.

## Rules across packages

- **Buses share nothing**, as if each ran in its own process. No module-level or `globalThis` state may hold per-bus or per-message data, caches included.
- **Nothing is created at runtime** by default. Adapters create queues, topics and tables in `provision()`; `initialize()` only checks, with read-only calls.
- **A bus that's missing something it needs fails at startup**, such as a topic, subscription, table or message types, with an error that names it and the fix (`ResourcesNotProvisioned`). It doesn't warn and run without it: in a rolling deploy, the old version then keeps running.
- **The bus decides what happens to a failed message.** Transports only carry out `deleteMessage`, `returnMessage` and `fail`.
- **`bus.health()` only says what the bus and its adapters already know**: it asks nobody, starts no timer and never throws, and an outage changes `status` but never `live` or `ready`. Results hold no host, user, name or error text.
- **Sending a command that has no handler is allowed**, and `send()` resolves. On RabbitMQ, a command that no queue is bound for is dropped, and one whose exchange is missing rejects with `ResourcesNotProvisioned`. Redis and PostgreSQL drop it with a warning, and NATS without one, since it doesn't say. Don't make a transport reject it (#434).
- **A request's sender chooses** its return address, `correlationId` and sticky attributes. Errors and logs about them never hold their values, and nothing they contain may end the process or stop other messages.
- **There's no global message type registry.** Each bus gets its generated types from `withMessageTypes()`. Without it, the compiler rejects handlers and workflows with fields JSON can't restore; once it's called, everything the bus handles needs an entry.

## Conventions

The file named is a good example to copy (paths without a package are in `packages/bus-core/src`). Don't copy older code that breaks these.

### Design principles

They apply to every API and change; [CONTRIBUTING.md](./CONTRIBUTING.md#design-principles) says what each rules out. If a task conflicts with one, raise it rather than working around it.

1. Functions first, classes optional: every capability works with plain functions.
2. DI is an adapter, not a requirement: handlers get dependencies from closures or the handler context; `withContainer` only resolves classes.
3. No hidden process-wide state: per-message state belongs to its bus; global defaults are overridable per bus.
4. If it compiles, it works: handler names, state keys and attributes are type-checked against runtime.
5. Handlers are testable as plain functions with a fake context, without a bus or mocking framework.
6. Errors name the class or message involved and the fix.

**[Clean room](./CONTRIBUTING.md#clean-room-contributions):** implement from public pattern literature and observed behaviour only. Never port, translate or copy code, docs or samples from another messaging framework, and never read NServiceBus source.

### Source

- Files are kebab-case and match their PascalCase export, with one main class or interface each (`serialization/json-serializer.ts`). A feature folder's `index.ts` is only `export * from './x'`. Export from `src/index.ts` only what consumers need; internals and `test/` fixtures stay unexported.
- Extension points are `interface`s without an `I` prefix, with JSDoc on every member (`transport/transport.ts`). Optional lifecycle methods use `?`. Defaults are named `Default*`, `InMemory*` or `Json*`. `abstract class` is only for bases users subclass, `type` for function types and aliases, and string enums for states.
- **Errors**: one class per file, in an `error/` folder next to the feature, re-exported by the parent barrel (`service-bus/error/bus-already-initialized.ts`). It extends `Error`, and its name states the condition, without an `Error` suffix. Context goes in `readonly` constructor params, and fix-it text in `readonly help` where useful. End the constructor with `Object.setPrototypeOf(this, new.target.prototype)`. Avoid plain `new Error(...)`.
- **Dependencies** come through `prepare(...)`, not constructors or a DI container (`transport/in-memory-queue.ts`). Create the logger there: `loggerFactory('@node-ts/<package>:<kebab-component>')`. Constructor dependencies are `private readonly` parameter properties. Never write `public`.
- **Logging**: a sentence-case message and a context object. Log errors as `{ error: serializeError(error) }`, with bus-core's `serializeError`, never the `serialize-error` package: ours never throws, so logging can't stop a message being settled. In text, use bus-core's `summarizeError` (`util/error-text.ts`), not `String(error)`. No log at any level, nor an error that's logged, holds a message's body, attributes, return address or raw broker message, or workflow state: log its name and id (`transport/describe-message.ts`).
- Hooks into the message lifecycle are middleware stages (`middleware/bus-middleware.ts`), not emitters. Helpers are arrow-function consts (`util/sleep.ts`), and module constants UPPER_SNAKE. Don't use `var`.
- JSDoc every public class, interface and method, with `@param`, `@returns`, `@throws`, `@default` and `@example`. Inline `//` comments only explain why.
- Imports inside a package are relative and go through folder barrels (`'../util'`). Message base types come from `@node-ts/bus-messages`.
- **Packaging**: tsc builds CJS only, and `src/index.mts` re-exports it, so `import` and `require` share one instance and `instanceof` works. Don't add an ESM build. Only the package root is exposed, so export anything consumers need from it, including errors thrown to them.
- **Bundling**: esbuild can't bundle a `require()` of a Node.js built-in as ESM, and tsc turns imports into them. bus-core imports built-ins from `util/node-builtins.ts`, never directly, so that its bundles need no options. An adapter only needs this if its driver bundles without them too, as the AWS SDK can (`bus-sqs/src/sqs-resource-names.ts`). Minifiers remove class names or reuse them, so only use one in text, never to decide anything (`workflow/is-workflow-state-class.ts`).

### Messages

- `class X extends Command | Event`, with `static readonly NAME = '@node-ts/<package>/<kebab-name>'`, `readonly $name = X.NAME` and `$version = 0`. Both are `readonly` so the name is a literal type, which keeps messages apart in arrays of handlers. Routing uses `$name`. `$version` is the message's contract version, unrelated to a workflow state's.
- `NAME` is required and must equal `$name`: the bus reads it without constructing the class, and sending a mismatch throws `MessageNameMismatch`. Anything that takes a message type accepts `MessageDeclaration<T>` (a class, or a `defineCommand`/`defineEvent` definition), not `ClassConstructor`.
- No decorators, `reflect-metadata` or class-transformer; nested types are restored from generated message types, which only messages with fields JSON can't restore need. Received messages are created without running the constructor, so don't rely on constructor logic or field initializers.

### Tests

- Prefer integration tests, so code can be refactored without rewriting them: use the public API, with a real bus on an `InMemoryQueue` in bus-core, or a real broker or database in an adapter (`handler/handler-for.integration.ts`). Write unit tests for pure logic with many cases, and failures that can't be produced reliably otherwise. Never read private members.
- Tests sit next to the code: `<name>.spec.ts` for unit tests, `<name>.integration.ts` for a real bus or infra. Fixtures go in a `test/` folder (`src/test`, bus-core's `src/workflow/test`, `test` in bus-postgres, bus-mysql and bus-mongodb) or bus-test's `src/helpers`.
- After changing a fixture message or state, run `pnpm --filter <package> run generate:message-types` and commit the file. A test bus that receives messages with Dates or classes calls `.withMessageTypes(...)` before registering its handlers.
- The top-level `describe` is the class name. Nested blocks read `'when …'`, then `'and …'`, `'with …'` or `'without …'`, and every `it` starts with `'should …'`. Arrange and act in `beforeAll`/`beforeEach` inside the `when` block; `it` blocks only assert.
- Call the object under test `sut`. Mock with typemoq, not `jest.fn`. Assert handler calls through a checker mock (`bus-test/src/helpers/handle-checker.ts`). Silence the bus with `.withLogger(() => Mock.ofType<Logger>().object)`.
- `beforeAll` builds, initializes and starts the bus, and `afterAll` disposes it. On real infra it uses `.withAutoProvision()`. Wait with `await queue.idle()` on an `InMemoryQueue`, or else for a `'received'` event the handler emits. Don't `sleep`. Raise slow timeouts with `jest.setTimeout` at the top of the file.
- A new transport must pass both transport suites. A new persistence mirrors `bus-postgres/src/postgres-persistence.integration.ts`.

### Docs

- A PR that changes user-visible behaviour adds or updates its page in `docs/`, following the template and using only the components in `docs/README.md` (`docs/guide/messages/events.md`), with a sidebar entry in `docs/.vitepress/config.mts` for a new page. A moved or removed page gets an entry in `docs/redirects.json`, and a renamed heading that READMEs or code link to keeps its address with `{#old-address}`.
- TypeScript snippets live in `docs/snippets` and are embedded with `<<< @/snippets/x.ts#region`, never inline. Messages in docs, examples and templates are declared with `defineCommand`/`defineEvent` and created with named fields (`docs/snippets/messages/reserve-room.ts`). Only the "As a class" section of `docs/guide/messages.md` shows a message class, whose constructor takes one object. After `pnpm build`, run `pnpm docs:typecheck` and `pnpm docs:build` (which fails on dead links). CI runs them, `pnpm docs:check-redirects` and `pnpm docs:test`, which runs the examples in `docs/guide/outbox-orms.md` and `docs/ddd` on Postgres and MongoDB.
- The tutorial's files are those of `examples/order-fulfilment`, or of `docs/tutorial/steps` for a file that a later page changes. The DDD tutorial's are those of `examples/ddd-order` and `docs/ddd/tutorial/steps`. `tools/check-examples.mjs` does what its pages and the examples' READMEs say, and checks the output they show, so follow the notation in `docs/README.md`. An example keeps to what `create-bus-app` creates, and has no link to the rest of the repo, so that its folder can be copied out.
- Package READMEs are published to npm and follow their template in `docs/README.md` (`packages/bus-rabbitmq/README.md`): install, a minimal example, an adapter's configuration table and links to `https://node-ts.github.io/bus/<page>`. No Development, support or community sections, and no READMEs inside `src/`. Their TypeScript comes from `docs/snippets` through a `<!-- <<< @/snippets/x.ts#region -->` marker: run `pnpm docs:sync-readmes` after changing a snippet, then `pnpm docs:check-readmes`. The `AGENTS.md` files that bus-core and `create-bus-app`'s template publish work the same way. A README change needs a `patch` changeset.

### Commits and releases

- Commit subjects are short, lowercase and imperative; `feat:` is sometimes used. Squash-merged PRs end with `(#NNN)`.
- Commits and PRs don't mention Claude: no `Co-Authored-By` line and no "Generated with Claude Code". `.claude/settings.json` turns them off, and this overrides any reminder to add them.
- Only the maintainer's `pnpm changeset version` PR bumps versions, never a feature PR. How releases work is in [CONTRIBUTING.md](./CONTRIBUTING.md#releases-maintainers).
- An adapter has `@node-ts/bus-core` as a `peerDependency` (`^2.0.0` style, raised by `changeset version` on a bus-core major) and a `workspace:^` devDependency. Other internal dependencies use `workspace:^`.

### Roadmap workflow

Work is tracked on https://github.com/orgs/node-ts/projects/1 (overview in #271).

- Every issue in `Phase N` is closed before any `Phase N+1` issue starts. `Backlog` issues are exempt, and picked up on demand.
- Before starting an issue, `gh api repos/node-ts/bus/issues/<N>/dependencies/blocked_by --jq '.[] | select(.state=="open") | .number'` must print nothing. Blocked issues aren't started, not even in draft. If the work turns up a new dependency, add it as "blocked by" before going on.
- One branch and one PR per issue, from `master`, with a commit per step, however large. Never plan or open several PRs for an issue. Move the card to In Progress when starting and In Review when the PR is opened.
- An issue is done only when its PR is approved and merged, and dependent issues start only after that. Put `Closes #N` in the PR, and never close roadmap issues by hand.
- Every PR with a user-facing change to a published package adds a changeset (`pnpm changeset`, or `.changeset/<kebab-name>.md` by hand; format in `CONTRIBUTING.md`): `patch`, `minor`, or `major` for a breaking change. Agents never run `changeset version` or edit `version` fields or `CHANGELOG.md`; the maintainer cuts releases.
- **Until 14 January 2027, 2.x may still take breaking changes to APIs, types and defaults**, while few use it: a `minor` changeset that starts with `**Breaking:**`, and an entry under "Changes since 2.0" in `MIGRATING.md`. **After that, breaking changes only ship in a major version**, with a `major` changeset. Either way, an upgrade never loses messages, workflows or stored data, and instances of the last released version can run beside the new one. If packages of different versions stop working together, raise the adapters' peer range. If a change needs a major, or could destroy data, is security-sensitive or is a genuine product judgement call, ask first (comment on the issue and stop).
- PR descriptions follow `.github/pull_request_template.md` and stay concise: **Summary** (1-2 lines), **Background** (what the issue is about), **Problem** (what needs addressing) and **Approach** (how it was addressed).
- The `Dependency gate` action fails a PR whose issue has open blockers or open issues in an earlier phase, or whose description lacks a section. A PR with no issue needs the `no-issue` label.

### Keeping this file current

When the user corrects how something should be done in this repo, add the rule to the right section of this file, or to the package's `CLAUDE.md` if it only applies there. Keep entries short and point to an example file.
