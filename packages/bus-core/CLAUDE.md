# bus-core

The bus, its extension points and the in-memory defaults. Read the root `CLAUDE.md` first. This is where things are, the rules that must hold, and why. For detail, read the JSDoc of the file named.

## Map

`Bus.configure()` returns a `BusConfiguration`, whose `build()` creates a `BusInstance`. That is only the public API and the lifecycle: its constructor wires up internal classes, one set per bus, which take what they use, never the `BusInstance`, and aren't exported from a barrel. Put new behaviour in the class that owns it. Paths are under `src/`.

- `service-bus/`: `bus-configuration.ts` has the options, the checks at `build()` and `prepare()`. `bus-instance.ts` has the startup order, polling loops, stop and dispose, `work-in-progress.ts` what that waits for, `close-period.ts` and `shutdown-budget.ts` for how long, and `interrupt-signals.ts` which signals it acts on. `message-processor.ts` takes one received message from its contexts to being settled.
- `receiver/batch-receiver.ts`: batches a `Receiver`'s host passes to `bus.receive()`.
- `handler/handler-dispatcher.ts`: the inbox check, handler contexts and calling handlers.
- `recoverability/abandoned-message-guard.ts`: what to do with a message whose earlier deliveries never finished.
- `recoverability/message-lease.ts`: holds one delivery's lease, renews it, and owns `ctx.signal`.
- `recoverability/message-settler.ts`: `failMessage()`, `returnMessage()`, and deleting, retrying or dead-lettering.
- `dead-letters/dead-letters.ts`: whose a dead letter is, which are listed, and replaying or removing them.
- `health/health-reporter.ts`: works out `bus.health()`. `request-tracker.ts` tells from requests the bus makes anyway whether what they go to answers.
- `middleware/middleware-pipeline.ts`: running the `incoming`, `handler` and `outgoing` stages, and the async context that `background` chooses for what `start()` leaves running.
- `wide-events/settled-message-reporter.ts`: `withWideEvents()` and `IncomingContext.onSettled()`. It has a `MessageRecord` for each message being handled, which the classes above tell what happens to it.
- `outgoing-message/`: `message-sender.ts` takes `send`, `publish` and `reply` as far as the outbox, the store or the transport, and `transport-sender.ts` calls the transport. `delayed-delivery.ts` works out due times, stores messages, and runs the dispatchers and inbox cleanup. `scheduled-message-dispatcher.ts` and `reply-dispatcher.ts` decide what to claim and what a failure does, `dispatch-loop.ts` when to check the store and pause, and `stored-message-sender.ts` sends one claimed message. `refusal-recorder.ts` counts what the transport refuses, which parks it, and `parked-messages.ts` lists, replays and removes that.
- `outbox/`: `outbox.ts` is what one message or `transaction()` buffers. `outbox-runner.ts` commits, flushes or rolls it back, and `committed-message-sender.ts` sends after a commit.
- `schedule/`: `withSchedule()`. `define-schedule.ts`, `parse-cron.ts` and `occurrences.ts` are pure. `schedule-runner.ts` decides when to look and try again, `schedule-store.ts` reads and saves how far each has got, and `occurrence-sender.ts` has the transaction that sends one.
- `provisioning/bus-provisioner.ts`: registering workflows, connecting, and creating, checking and pruning resources.
- `workflow/registry/workflow-registry.ts`: turning workflows into handlers, lookups and saving state.
- `transport/transport.ts` and `workflow/persistence/persistence.ts`: the adapter contracts, whose JSDoc is the specification. The in-memory defaults are next to them.
- `testing/`: the fakes exported for consumers' tests.

### Where to start

- **An option:** `bus-configuration.ts`, then the class that uses it.
- **A handler's abilities:** `handler/handler-context.ts` and `HandlerDispatcher.createHandlerContext`. Extend `HandlerContext` rather than adding another way to reach the bus, and update the fakes in `testing/` in the same PR.
- **A hook into the message lifecycle:** the contexts in `middleware/`. There are no lifecycle emitters.
- **Why a message was retried, deleted or dead-lettered:** `MessageSettler.settleMessage`.
- **Where a delayed message goes:** `DelayedDelivery.storeAndSettle` stores it, or `OutboxRunner.commitOutbox` for one sent in a handler or `transaction()` with `withOutbox()`. Once due, the `ScheduledMessageDispatcher` of any started bus that dispatches from that store claims it, and sends it with `StoredMessageSender` and `TransportSender.sendStoredMessage`.
- **An adapter contract:** `transport.ts` or `persistence.ts`, then every adapter, the suites in bus-test, and the `add-transport`/`add-persistence` skills.

### Optional members

- Require a member of an adapter contract only if every adapter that was released for this major version has it, a custom one can always implement it in a few lines, and leaving it out makes the bus worse. `build()` then refuses a transport without it (`transport/assert-transport-methods.ts`), since an older one was never checked by the compiler. What says what a broker or database can do stays optional, and so do lifecycle methods.
- What the bus gives an adapter that an older bus-core doesn't, such as `reportUnreadableMessage`, stays optional, since the adapters' peer range allows that bus-core.
- What a bus always has on `HandlerContext` or `IncomingContext` is required, and `handlerContext()` and `workflowContext()` give it to fakes. `TransactionContext` has no such fake, so its `failTransaction` stays optional.

## Buses share nothing

- Contexts, message types and the default logger factory are per bus. Don't add module-level or `globalThis` state that holds per-bus or per-message data, caches included: put it on one of the bus' internal classes. The two that exist (`TRANSPORTS_IN_USE`, `PERSISTENCE_USERS`) only track instances, weakly.
- A transport is one queue and one connection, so a second bus using it throws `TransportAlreadyInUse`. Serializers and persistence may be shared: a serializer gets the bus' message types on each call, a persistence stores plain JSON, and only the last bus using a persistence disposes it.
- Code reads the current message through the bus' own `AsyncLocalStorage`, so `failMessage()`, `returnMessage()` or a send on _another_ bus inside a handler is outside its context: the first two throw, and the send inherits nothing.

## Startup and shutdown

- `initialize()` keeps this order, so mistakes fail before anything is touched: register workflows, check message types, the container and that a scheduler can dispatch, auto-provision, initialize the persistence, connect and initialize the transport.
- Once `withMessageTypes()` is called, message types must cover every handled `$name` and workflow state (`MessageTypesMissing`). Send-only buses and custom-handler messages are exempt.
- `provision()` and `prune()` never resolve anything from the container, since they run at deploy time.
- Workflows are registered and the transport connected once, by whichever of `provision()`, `prune()` and `initialize()` runs first. A failed registration is rethrown, never skipped, and a failed `connect()` tried again.
- Send-only buses use their persistence too, to store delayed messages.
- Lifecycle steps run one at a time (`inTurn`), so an adapter never gets two at once. `start()` and `stop()` change the state when called, and a later call cancels a start that's still waiting (`startStopCalls`).
- `dispose()` stops receiving, waits for the user's code that had begun by then, however long it takes, and then gives the broker and database 25 s (`ClosePeriod`). Nothing closes before that code ends, and what begins later isn't waited for. `stop()` waits the same way, but closes nothing. On a bus that's already stopping, it waits for that stop: a signal may have got there first. `send()` and `receive()` are refused once closing begins (`isClosed`), not at `dispose()`, since handlers may still send.
- `WorkInProgress` knows what had begun: whatever a worker, `receive()` or `transaction()` starts belongs to it. Call the user's code through `runUserCode()`, and what the bus does for it, such as `next()`, through `runBusWork()`, during which the caller only waits. The 25 s run while there's only bus work, so a store that hangs under a message can't hold up `dispose()` for good. If the store does answer and the message's handler begins, they start once that ends. When they're up, the bus logs the messages it was settling and aborts the `signal` adapters get in `dispose()`, which must destroy their connections.
- **`withShutdownTimeout()`** (`ShutdownBudget`, one from each `start()` to the next): `stop()` and `dispose()` share it, in-between time isn't counted, and overlaps count once. Its object is the only place that knows what's left. Near the end every lease's signal is aborted with `BusShuttingDown`, and a failure after that goes back without asking the policy. Once `dispose()` gives up, `assertNotGivenUp()` (the fence) refuses to commit, save, flush or settle, but a flush that had begun goes on, since stopping it halfway would send some messages twice. Without the setting nothing is fenced and the waits are as in 2.0. Sends and `transaction()` calls outside a handler are limited by the bus (`limit()`), and what failed ones used comes back with time, so a paused bus can go on sending. A `transaction()` that may have been committed never rejects with `ShutdownTimeoutPassed`, but with `TransactionOutcomeUnknown`. Sends aren't limited with `timeoutMs`, which tells a transport that the message is stored.

## Leases

- `MessageLease` renews every third of `transport.leaseMs`, until settling begins or `withMaxLeaseRenewal()` (5 min) is reached. It never decides what happens to a message, and core never waits for a renewal: the transport makes sure that a late one changes nothing.
- `renewLease()`: `false` only if the message is certainly lost. A throw means unknown, so the bus tries again, and only reports the lease ended once it has run out. If a later attempt succeeds, the message was still held.
- Renewals stop when the bus gives up on `dispose()`, or a handler that hangs would hold its message for minutes.

- **Signals** (`InterruptSignals`): a bus disposes itself, unless something other than a bus listens for that signal, when it only stops. Listeners of buses are told apart by a symbol on the function, so there's no shared state. It must look before any listener runs (`prependListener`), since one added with `once()` is gone afterwards, and act after they all have, since the application may stop the bus itself. It listens on for a second, even once it's disposed, because one Ctrl+C can arrive several times, and then stops, so that the next signal ends the process. To listen again, add the listener before removing the old one: Node.js drops a signal that has arrived if its last listener goes before it's dispatched (#465). Never call `process.exit()`.
- When no bus has anything to finish (send-only or initializing), the signal goes back to Node.js. A process that only sends would otherwise survive Ctrl+C if it also runs, say, an HTTP server. Linux drops that signal for process 1 of a container, so if the process is still there, buses that aren't send-only dispose themselves (`onOutlived`), and `initialize()` then resolves.
- A bus that only stopped warns if nobody disposes it within 5 s. A library's listener looks like the application's, so the text must be right for both.
- After a signal, nothing may reject that the application is likely to be awaiting (`initialize()`, `start()`): an unhandled rejection would end the process while another bus finishes its messages.

## Health

- `BusHealth` answers three questions, and mixing them up restarts healthy services: `live` (would a restart help), `ready` (may a rollout go on) and `status` (does it work now). Only a transport's `failed`, having given up for good, ends `live`. An outage only changes `status`, once it's 5 s old.
- `ready` needs proof that the bus receives, since `start()` resolves before the broker has accepted a consumer or answered a read. It's kept until the next `start()`.
- `connectionHealth()` is optional on both contracts, and stays so: an adapter may be older than bus-core, and those before 2.2 lack it. What it returns is checked and copied (`healthOf`), since it may be the application's own. Adapters import only its type, so that they run with an older bus-core.
- One failure is never an outage: a second has to come 5 s later with no answer in between. Only an answer ends it, not a request being given up on.
- A handler that takes long is reported in `handling`, and never judged.

## Provisioning and pruning

- Nothing is created at runtime unless `withAutoProvision()` is set. `initialize()` passes adapters `verifyResources`, and they throw `ResourcesNotProvisioned` from read-only checks. Only `autoProvision` lets a transport create something later, such as a topic on first publish.
- `messageNames` covers handled messages, those of schedules, those listed with `withSentMessages()`, and every message type that isn't workflow state, so send-only buses provision topics for what they send. `provision()` warns when a transport with `hasMessageTopics` is given neither of the last two. `getProvisionedMessageNames()` gives them to bus-cli. With `withResourceVerification({ sentMessages: true })`, `initialize()` has the transport's `findMissingMessageTopics` check them all, send-only buses included; it's opt-in until 3.0, since 2.0 services may run with a missing topic. A send to a missing topic throws `ResourcesNotProvisioned` with the message's name, which makes its text say `withSentMessages()` rather than only `bus provision`. A scheduler sends other services' messages, so `sendsAnyMessage` widens its permissions.
- `prune()` must never remove something live. To a bus configured for another environment, every live subscription looks orphaned. So it refuses doubtful buses (`PruneRefused`), and transports list first and throw `PruneResourcesMissing` when something the bus needs is absent. Transports only touch what's attached to their own queue, never topics, exchanges, queues or persistence. SQS, RabbitMQ, Google Pub/Sub and NATS implement it.

## Receiving and settling

- Order: handling context, lifecycle context, `incoming` middleware, handler lookup, outbox, inbox, then every handler at once, each in `handler` middleware.
- A message is settled exactly once, after the incoming chain and outside it. So incoming middleware that doesn't call `next()` gets its message deleted. With a `Receiver`, the host deletes handled messages, and a retried one is also reported to it as failed.
- `failMessage()` and `returnMessage()` only set flags. A failed message is dead-lettered even if something then throws, without asking the policy. A throw or `returnMessage()` asks the `RecoverabilityPolicy`.
- **Messages that never finish** (#372): transports only count `abandonedDeliveries` and `setAside` a message, and `AbandonedMessageGuard` alone holds the rule. It runs before incoming middleware, which may be what crashes. A crash abandons every message being handled, so one at a time gets its last attempt, after a wait that lets the others on theirs be set aside first. Setting aside must take longer than that wait.
- When in doubt, dead-letter: a policy that throws or returns nonsense does, and so does a retry the transport refuses (`MessageNotSendable`). `fail()` must take any message.
- **Dead letters** (#381): transports yield every dead letter with the facts, and `DeadLetters` alone decides whose it is: what the broker recorded (`movedFrom`), or else the `endpoint` in `bus-failure`. One that doesn't say is only counted, never guessed at. Changes happen one at a time, each a copy and then a removal, so an interruption repeats at most one, which `DeadLettersIncomplete` names in `inDoubt`. An id that wasn't found is only gone if the read was complete, so `incomplete` goes with `notFound` everywhere. Nothing logs more than ids and counts. The adapters' peer range allows a bus-core without it, so they import only its types.
- A message with no handler fails with `HandlerNotRegistered` before the outbox and inbox, so it's retried and then dead-lettered: during a rolling deployment, a new instance can still take it (#371). Only `withUnhandledMessages()` deletes it, as the innermost incoming middleware, so user middleware sees it as handled. A workflow `when` that matches no instance does have a handler, so its message is deleted.
- `InMemoryQueue` drops unhandled messages before queuing, since no other instance could read them.
- A message with a `readError` is only reported as failed: no middleware, policy or settling.

## Wide events

- Every attempt ends in exactly one `SettledMessage`, whatever goes wrong. `MessageProcessor` reports it after settling, outside the message's async contexts, and `giveUp()` reports what's left when `dispose()` gives up. Whichever is first wins. A new way for a message to end needs a `MessageOutcome`.
- Nothing about it can delay, fail or change a message: the function isn't awaited, what it throws or rejects with is only logged, and each consumer gets an object of its own.
- **`onSettled` takes a function and not a promise**, since middleware that awaited one would wait for itself.
- Messages a transport can't read never reach the bus, so it calls `reportUnreadableMessage()` of its `initialize()` options.
- Only what the bus decides goes in an event, and never a body, attribute, return address or state. An error has no stack.
- An event that nobody gets isn't built: sampling is decided from the outcome first. Without `withWideEvents()` or `onSettled()`, a message only costs its record.
- **The `background` stage** (#508) lets `openTelemetry()` drop the span that's active in `start()`. The bus doesn't leave the async context by itself, since an application may rely on its own store there. `MiddlewarePipeline.enterBackground()` asks for the context once, before anything is started, so a `background` that throws or doesn't call `run()` leaves nothing to stop. Begin any new loop or timer of `start()` inside the function it returns.

## Sending

- `send()`, `publish()` and `reply()` run the `outgoing` middleware when they're called. Its last step snapshots the message, asks `Transport.assertSendable`, then buffers it in the outbox, stores it if delayed, or sends it. Flushing never runs middleware again.
- `correlationId` and sticky attributes are inherited from the message being handled. `messageId`, `sentAt` and `replyTo` never are.
- `assertSendable` and `resolveReturnAddress` are synchronous, so a send that a handler doesn't await still reaches the outbox before the handler resolves.
- **A refused send in an open outbox doesn't reject.** The request's sender chose the inherited attributes and return address, so they can cause the refusal, and an un-awaited rejection would end the process. The outbox keeps the first refusal (`Outbox.refuse`), and it fails the message, or rejects the `transaction()`, once the work finishes. Middleware sees `next()` reject, but catching that doesn't save the message. `TransportHeaderReserved` and other developer mistakes always reject.
- To know that a message was sent, use `OutgoingContext.dispatched` (`outgoing-context.ts`), not `next()`, which only buffers it in a handler.

## The outbox

- There's one per received message, shared by its handlers, and one per `transaction()`. It's flushed once every handler resolves, and dropped if any fails or the message was failed or returned.
- Workflow state is held with it. The `WorkflowRegistry` reads and saves through `UnitOfWorkContext`: the transaction with `withOutbox()`, or a `BufferedWorkflowStateStore` without.
- Without `withOutbox()`, saves are applied first, each checking `$version`, then messages are sent. If a save fails part way, the messages of the scopes already saved are still sent, because on the retry those handlers find their state saved and could skip sending. That's what `UnitOfWorkScope` tags are for.
- Sends from incoming middleware, or after the handlers resolved, go straight to the transport. Sends after a failure are dropped with a warning.

### With `withOutbox()`

- Every message is stored in the transaction, which is committed before any is sent. After the commit nothing may fail the received message: its work is kept, so errors are only logged and a dispatcher sends what's left. `dispatched` settles at the commit.
- Messages to send now are stored with a relative `leaseMs`, so the store's own clock applies and no dispatcher sends them at the same time. No send starts with less than `sendTimeoutMs` left on the lease. Replies are sent last, so one that hangs holds nothing back.
- `commit` and `rollback` end the transaction even when they throw, and `commit` throws `TransactionRolledBack` if the database rolled back instead.
- `bus.transaction()` in a handler joins its transaction. If the joined work throws, the whole message is rolled back, even if the handler caught the error.
- `failTransaction()` on the context of `bus.transaction()` does the same without a throw (`Outbox.setRollbackOnly`), for code whose caller may catch its error. It's bound to the transaction it came with, not to the current one, and optional in the public type, since a context can be the application's own.
- `ctx.transaction` is `unknown`. Each adapter exports an accessor that checks it (`postgresTransaction(ctx)`, `mongoSession(ctx)`) and throws `TransactionNotActive`, and a fake for tests. Incoming middleware has no transaction.
- **Inbox:** `recordIncomingMessage(endpointName, messageId)` comes first in the transaction. `false` means already handled: the handlers are skipped and the message is deleted. The record rolls back with a failed message, so retries and replays are handled. A record held by another open transaction must block until that ends. Messages without a `messageId` are always handled.
- `failMessage()` or `returnMessage()` after the commit (incoming middleware after `next()`) warns, since the inbox will skip the retry.

## Stored messages

- Any started bus sends any row in its store through its own transport, so buses that share a store must share a broker. The outbox uses them too, so keep the contract generic.
- A row is deleted once it's sent, even if that's after its timeout, and never otherwise. A failed one keeps its lease, which grows with each claim.
- `TransportSendOptions.timeoutMs` is only set for stored messages, which the bus sends again. A transport must reject within it and not send afterwards. Without it, nothing resends the message, so wait as long as it takes.
- **Scheduled sends** pause like a circuit breaker when the store can't be claimed from, or two different messages fail for the first time with no success between them. One bad message must not stop the rest, so a row that failed before, or fails with `MessageNotSendable`, never counts towards pausing. While paused by sends, it probes with single messages, and only one that's sent ends the pause. A pause because of a failed claim ends with the first claim that works, even an empty one (`DispatchLoop.claim`, #499).
- **Replies** have their own dispatcher, because their addresses come from requesters and a failure says nothing about the broker (#402). A failed reply never pauses anything, and each only takes up one send.
- **Parking** (#410, `withDelayedDelivery({ parkAfterRefusals })`, off by default): only `EndpointNotFound`, `MessageNotSendable` and `ReturnAddressInvalid` count (`refusal-recorder.ts`), since they say the message is at fault. What's stored of them is our own text and at most the broker's error code (`describeRefusal`), since a broker's text can quote a value. Nothing else may, however often it fails: an outage must never park a message, and counting less later would break users. The count is in the store and matches the claim's `attempts`. A failed write isn't retried, since it may have been applied. A replay keeps `attempts`, or replayed messages that still fail would pause scheduled sends. `assertParkingIsPossible()` fails `initialize()` when the persistence can't park, or the bus can't be started. `dispatch: false` is allowed, since it says that another bus sends, whose configuration may be shared.
- `listParkedMessages()`, `replayParkedMessages()` and `removeParkedMessages()` (`parked-messages.ts`) work without `initialize()`, and don't take turns with lifecycle steps, so a handler can call them while the bus stops.
- A bus that never dispatches (send-only, with a `Receiver`, or `dispatch: false`) only stores. It throws `DelayedDeliveryNotSupported` if its persistence isn't durable or used by another bus, since nothing would ever send the message.
- `asScheduler()` only dispatches: it has no queue or handlers, and needs no message types.

## Schedules

`withSchedule()` (#385) sends one message for each time, whatever instances run and whenever one dies. The clean room rule applies to its parser too: it follows `crontab(5)`.

- **One transaction sends a time, with or without `withOutbox()`:** the inbox record (`hashedUuid`, so a UUID, and never the message's own id, or the inbox would skip the message), then `last` in the state, then the user's function, then the stored message. The inbox record makes others wait; the state is what a later start goes by, since the inbox forgets.
- The state is a `WorkflowState` called `bus_schedules`, so persistences need nothing new. It's keyed by `endpointName` and id, and `definition` tells whether the times changed.
- The message's id hashes its `$name` too: two services' schedulers can have the same name and schedule id.
- **A time over a minute ahead of the clock says nothing**, whoever wrote it, in memory or stored: a wrong clock mustn't stop a schedule until it's caught up with.
- Nothing may hold a schedule for good: the transaction gets `timeoutMs` (10 s), and each check a deadline (15 s, longer than that and than a send), after which it's rolled back and sends nothing. At most two checks run at a time, after a random wait, since hundreds may be due at once on every instance. A check keeps its slot until its transaction has ended, not until it returns: middleware may never, and a silent connection must not take the whole pool.
- `ScheduledMessages` calls each function once before anything is touched, to know its `$name`, so its topic is provisioned and always checked.
- **A bus without schedules does exactly what it did**: no state, query, permission or timer. Keep whatever you add behind `hasSchedules`.
- Tests: `bus-instance-schedules.integration.ts` runs a bus on fake timers. Its read loop pauses on the real clock, so wait for a handler with `queue.idle()`. `createFrequentSchedule()` in bus-test makes one that's due every second.

## Replies

- The bus stamps `replyTo` (`returnAddress`, or else `endpointName`) on every message unless it's send-only, a scheduler, or the caller passes `replyTo`, even as `undefined`.
- `ctx.reply()` only works while its request is being handled in the current async context, compared by identity with the _received_ message (`getReceived()`), because workflow handlers run in a copy of the handling context.
- A reply inherits attributes from the request as it arrived, not from the handling context, which a workflow handler gives its own `workflowId`. Otherwise replies between workflows would go to the wrong instance.
- Replies can't be delayed. Only the transactional outbox stores them, with a `destination`.

## Handlers and containers

- Without message types, `withHandler`, `withCustomHandler` and `withWorkflow` reject fields JSON can't restore at compile time: bus-messages' `unrestored-fields.ts` is the rule, `service-bus/needs-message-types.ts` applies it to registrations. `withMessageTypes()` returns `BusConfigurationWithMessageTypes`, whose registrations aren't checked. `needs-message-types.spec.ts` pins the compiler's error text. Subtype reduction can drop a type from an array of handlers before the check sees it, which literal `$name`s (`static readonly NAME`, `readonly $name`) prevent. Don't add a type-only field to `Message` for it: that breaks declaration emit and `keyof`. The runtime warning (`unrestored-value-warning.ts`) never logs nested keys, which can be personal data. Measure `tsc --extendedDiagnostics` when changing these types, and try TypeScript 5.0 and 7 as well as the repo's.
- A message with a schema travels as the schema's input. The schema is applied once per delivery, in `HandlerDispatcher`, before the outbox and inbox, never in a serializer: stored messages are read and written there too. A mismatch calls `failMessage()` and throws `ReceivedMessageSchemaMismatch`, so the policy isn't asked. Never log or attach the schema's issues, their paths, or an error it threw: they quote the message and keys its sender chose. Handlers get the output, which is marked, so that sending it throws `ReceivedMessageNotSendable`. The definition's `'~schema'` marks it, not `schema`, which an app's own class may have.
- Schemas are synchronous, and only the promise `validate()` returns is handled. One a library drops can reject and end the process, even for values a sender chose: a documented exception to the rule against that. Handling every promise with `promiseHooks` of `node:v8` was tried and isn't used: it slowed awaits for the whole process for good, broke Bun and missed later promises.
- `UnrestoredValueWarning` covers what the types can't see: it warns once for each `$name` sent to itself, or saved as state, with such a value.
- `withHandler` rejects what the bus can't call (`HandlerNotRecognized`) without constructing it. A class whose `messageType` is a field, not a getter, is then constructed once just to read it.
- Without a container, classes are constructed with `new`, so `build()` rejects constructors with arguments.
- Scope per-message containers on `ContainerContext.transportMessage`, not `message`: every delivery gets a new one, while `InMemoryQueue` reuses the message object (#353). Transports must return a new `TransportMessage` for each read.

## Workflows

- Class workflows and `defineWorkflow(State)` become the same `WorkflowHandlers` in the registry. Give both styles any new feature.
- State is stored under its `$name`, so two workflows can't share one (`WorkflowNameAlreadyRegistered`, #457). They only kept apart while no lookup or inherited `workflowId` matched the other's instance, which nothing can check. A class workflow's state is only known once `configureWorkflow` is read, so `WorkflowRegistry.initialize()` refuses it. Class names may be minified, so errors describe a workflow by its messages too.
- A state's `$name` must be a field (`getWorkflowStateName`), since copying and saving the state only keep fields. Without a saved `$name`, Postgres and MongoDB don't find the instance and its messages are dropped, so it's refused before connecting.
- `configureWorkflow` is called on `Object.create(prototype)`, so nothing is constructed or resolved at startup (#354). Fields are `undefined` there. The workflow is only resolved to handle a message.
- `testWorkflow()` shares `applyWorkflowStateChange` with the registry, so tests merge state as the bus does. It keeps `$workflowId`, `$version` and `$name` whatever a handler returns.
- Without a custom lookup, `when` matches the `workflowId` sticky attribute, which every message sent or published from a workflow handler carries, so replies find their instance.
- Lookups match by value and type. One that returns nothing usable finds no instance and warns, rather than failing the message's other handlers.
- **Keys** (#518): a `startedBy` with a mapping has one instance for each value of `mapsTo`. The registry looks by the field, so instances saved without a key are found, and then inserts with a hash of the state's `$name`, field and value (`workflow-key.ts`), which the persistence keeps unique. A conflict is retried, and the retry finds the instance. `workflow-instance-finder.ts` looks for instances, and `resolve-keyed-start.ts` decides what a start does, for `testWorkflow()` too.
  - `ifRunning` has no default on purpose: either one fails silently where the other is needed.
  - `insertWorkflowState` is a method of its own, since an override of `saveWorkflowState` would drop an argument it doesn't know. `assertWorkflowKeysSupported` refuses a persistence or transaction that overrides only `saveWorkflowState`, at startup and on each insert. It compares where the two are declared, so adapters declare both as methods. The transaction is checked by beginning one in `initialize()`, only with keys and `withOutbox()`.
  - A persistence waits about a second at most for a key that an open transaction holds, then throws `WorkflowKeyHeld`. `MessageSettler` sets the message aside for 2 to 5 seconds, or returns it where the transport can't, and never dead-letters it for that. A committed holder is a plain `WorkflowKeyConflict`, which counts, so that a key that stays stuck reaches the dead letter queue.
  - `hasKey` is only on a workflow that has one, so nothing changes for the others.
  - Never log a key, its value or its hash. `WorkflowKeyInvalid` says its type or length.
  - `ifNotFound: 'retry'` ignores a message only if every instance found is complete. A running one was saved between the two lookups, so it's retried.
- `FunctionWorkflow`'s second type parameter collects the messages it handles. It's used in an invariant phantom property (`[handledMessages]`), or `[workflowA, workflowB]` in a variable would keep only one type, and lose the other's Date.
- **Types:** returned fields are checked against the state up to 20 levels deep (`CheckedWorkflowHandler`), except when the handler annotates its return type. The check goes level by level, since following each path never ends in a recursive state, and only follows paths to name a mistake it has found (`workflow-state-change.ts`). `recursive-workflow-state-types.spec.ts` pins the error text. Both type parameters of `WorkflowMapper` are `out`; without either, an unrelated workflow's mapper is accepted. So store handler names as `string`, and write argument checks in terms of `THandlerName`: anything else typed by the workflow's keys breaks the variance (TS2636).

## Conventions here

- **`BusConfiguration` methods**: JSDoc (with `@default` where relevant), return type `this`, open with `if (!!this.busInstance) throw new BusAlreadyInitialized()`, end with `return this`. Defaults are private field initializers.
- `BusInstance`'s constructor is private, to keep internal types out of the public ones. `build()` calls `BusInstance['create']`.
- A transport's `prepare()` gets `CoreDependencies`, a persistence's only a logger factory, and the workflow registry's the internal `BusDependencies`. Don't widen the first two.

## Tests

- Behaviour is tested by feature in `service-bus/bus-instance-<feature>.integration.ts`, on a real bus with an `InMemoryQueue`. `test/` has the fixtures, such as `RecordingInMemoryQueue`.
- bus-core can't depend on bus-cli, so message types come from `testMessageTypes` and `messageTypesFor(...)` in `src/test`, not a generated file.
- Inbox cleanup starts after a random delay: mock `Math.random` to 0 to run it at once. `LifecycleQueue` fails or holds up any lifecycle call.
- Types are tested with `@ts-expect-error` in `*-types.spec.ts`.
- `bus-instance-signals.integration.ts` sends real signals to `test/signalled-service.mts`, which runs the built package, so build first.
