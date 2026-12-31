import {
  Command,
  Event,
  Message,
  MessageAttributes
} from '@node-ts/bus-messages'
import { ConnectionHealth } from '../health'
import {
  ProvisionedResource,
  ProvisioningPlan,
  PruningPlan
} from '../provisioning'
import { MessageFailure } from '../recoverability'
import { CoreDependencies, DisposeOptions, Milliseconds } from '../util'
import { TransportMessage } from './transport-message'
import { TransportOutgoingMessage } from './transport-outgoing-message'
import { TransportSendOptions } from './transport-send-options'

/**
 * What a bus tells its transport when it initializes it, such as the messages that it handles
 */
export interface TransportInitializationOptions {
  /**
   * The `$name` of every message the bus has handlers or workflows for
   */
  handledMessageNames: string[]

  /**
   * The topics custom handlers receive from, as they were passed to `withCustomHandler()`. They're managed outside the
   * bus, so the transport subscribes its queue to them, but doesn't create them.
   */
  topicIdentifiers: string[]

  /**
   * Whether the bus handles a message, by its name or with the resolver of a custom handler. It's for a transport with
   * no broker to keep a message for, such as `InMemoryQueue`, which drops what nothing would handle.
   */
  isHandled(message: Message): boolean

  /**
   * If the bus only sends, so it needs no queue or subscriptions
   */
  sendOnly: boolean

  /**
   * Whether to check that every resource the bus receives through exists, such as its queue and subscriptions, and
   * throw `ResourcesNotProvisioned` if any don't. Use read-only calls, and create nothing.
   * It's `false` when the bus was configured with `withResourceVerification(false)`, or has just provisioned.
   */
  verifyResources: boolean

  /**
   * Whether the bus was configured with `withAutoProvision()`, and so has just called `provision()`. Only then may
   * the transport create resources it finds it needs later, such as the topic of a message sent that isn't in the
   * bus' message types or `withSentMessages()`. Otherwise it must create nothing at runtime.
   */
  autoProvision: boolean

  /**
   * Whether `withMaxLeaseRenewal()` was called, so that `initialize()` throws if the transport can't find out `leaseMs`. A
   * transport otherwise logs a warning and leaves that undefined, and messages are handled without being renewed.
   * @default false
   */
  requiresLeaseRenewal?: boolean | undefined

  /**
   * Tells the bus about a message that the transport received but couldn't read, and dead-letters itself, so that
   * `withWideEvents()` reports it. The bus never sees the message otherwise. Call it once for each, when moving the message
   * begins. It never throws, and only a bus-core older than the transport leaves it out.
   * @param failure what the message is dead-lettered with, from `createMessageFailure()`
   * @param deadLettered settles once the message has been moved, or couldn't be. The transport still has to handle its
   * rejection.
   * @example
   * const deadLettered = this.deadLetter(raw, failure)
   * this.reportUnreadableMessage?.(failure, deadLettered)
   * await deadLettered
   */
  reportUnreadableMessage?:
    | ((failure: MessageFailure, deadLettered: Promise<unknown>) => void)
    | undefined
}

/**
 * What a transport needs to know to create the queues, topics and subscriptions of a bus
 */
export interface TransportProvisionOptions {
  /**
   * The `$name` of every message the bus has handlers or workflows for
   */
  handledMessageNames: string[]

  /**
   * The topics custom handlers receive from, as they were passed to `withCustomHandler()`. They're managed outside the
   * bus, so the transport subscribes its queue to them, but doesn't create them.
   */
  topicIdentifiers: string[]

  /**
   * The `$name` of every message the bus handles, has message types for (see `withMessageTypes()`) or lists with
   * `withSentMessages()`, without workflow state. A transport that routes each message through its own topic or exchange provisions one for each of these, so
   * senders and receivers can be deployed in any order.
   */
  messageNames: string[]

  /**
   * If the bus only sends, so it needs no queue or subscriptions
   */
  sendOnly: boolean

  /**
   * Whether the bus may send messages of any type, not only those in `messageNames`, such as a scheduler
   * (`asScheduler()`), which sends the scheduled messages of every service that shares its persistence. Its runtime
   * permissions then allow publishing to any topic or exchange.
   */
  sendsAnyMessage: boolean

  /**
   * Whether the bus calls `findMissingMessageTopics()` when it initializes, so its runtime permissions must allow what that
   * does
   * @default false
   */
  verifyMessageTopics?: boolean | undefined

  /**
   * Only work out the plan, without connecting to the broker or changing anything
   */
  dryRun: boolean
}

/**
 * What `Transport.prune()` is given: the messages the bus handles now, whose subscriptions or bindings are kept, and what
 * may be removed. The bus always has a queue, since `bus.prune()` refuses one that only sends.
 */
export interface TransportPruneOptions {
  /**
   * The `$name` of every message the bus has handlers or workflows for
   */
  handledMessageNames: string[]

  /**
   * The topics custom handlers receive from, as they were passed to `withCustomHandler()`. They're managed outside the
   * bus, but the queue's subscriptions to them are the transport's.
   */
  topicIdentifiers: string[]

  /**
   * The `$name` of every message the bus handles, has message types for or lists with `withSentMessages()`, without
   * workflow state
   */
  messageNames: string[]

  /**
   * Removes what's found. Without it, the transport only reports what it would remove, with read-only calls.
   */
  apply: boolean

  /**
   * When set, only these resources may be removed: what an earlier `prune()` returned, once someone approved it.
   * Report and remove only what's both in it and still found now, matched on what identifies it on the broker (such
   * as a subscription's ARN), and report each one in it that isn't found now in `notFound`.
   */
  only?: ProvisionedResource[] | undefined

  /**
   * The topics or exchanges whose subscription or binding is kept even though the bus doesn't handle them, by the
   * names or identifiers they have on the broker. One the queue isn't subscribed or bound to is refused with
   * `PruneResourcesMissing`, even with `allowMissing`, since it's more often a mistyped name.
   */
  keep: string[]

  /**
   * Prunes even when a subscription or binding the bus needs is missing or can't be checked. Without it, the transport
   * throws `PruneResourcesMissing` before removing anything, with or without `apply`.
   */
  allowMissing: boolean
}

/**
 * What a bus tells its transport when it connects it
 */
export interface TransportConnectionOptions {
  concurrency: number
}

/**
 * How a transport reads dead letters
 */
export interface TransportReadDeadLettersOptions {
  /**
   * The ids or `messageId`s the bus looks for, if it looks for some. It's a hint: a transport whose broker can filter reads
   * less, and any other ignores it, as the bus checks each one again.
   */
  ids?: string[] | undefined

  /**
   * Call it, at the latest before the loop ends, if there may be dead letters this read didn't see, such as those another
   * reader holds. The bus then never says that one is gone, or that there are none.
   */
  onIncomplete?: (() => void) | undefined
}

/**
 * A dead letter, as a transport reads it. The transport passes on what the broker says. Whose it is, whether it's one of
 * those looked for, and what's shown of it is up to the bus.
 */
export interface TransportDeadLetter<TRaw = unknown> {
  /**
   * Identifies the dead letter. It must stay the same each time it's read, and a message that fails again must get another
   * one. A place in the queue isn't enough, since looking can change that.
   */
  id: string

  /**
   * The `endpointName` of the service it was dead-lettered from, if the broker recorded that. It wins over the
   * `bus-failure` header, so leave it out if a sender could have written it and the two disagree, or if it's about an
   * earlier time. If only the name is the same, such as that of a queue in another account, give the queue's full address.
   */
  movedFrom?: string | undefined

  /**
   * The `bus-failure` header (`FAILURE_HEADER`) as the broker has it. The bus only reads it if it's a string.
   */
  failureHeader: unknown

  /**
   * The `messageId` attribute of the message
   */
  messageId: string | undefined

  /**
   * The message as the bus' serializer wrote it, or `undefined` if it can't be found. The bus only reads the `$name` from
   * it.
   */
  body: string | undefined

  /**
   * What the transport needs to replay or remove it
   */
  raw: TRaw
}

/**
 * An error of `replay()` or `remove()` which says that the dead letter is as it was, so nobody has to check whether it's in
 * two places. An adapter sets the field on its own error, or on that of its driver.
 */
export interface DeadLetterUnchangedError extends Error {
  isDeadLetterUnchanged: true
}

/**
 * What a transport does with its dead letter queue, for `bus.listDeadLetters()`, `replayDeadLetters()` and
 * `removeDeadLetters()`. The bus calls it after `connect()`, but maybe without `initialize()`, and while it receives and
 * sends.
 */
export interface TransportDeadLetters {
  /**
   * Reads the dead letter queue from the front.
   *
   * Yield every dead letter that's there when it begins, those of other services too, then end, even if more keep arriving.
   * What's yielded is held until the loop ends, so that the bus can change it. If a broker can't show a message without
   * taking it, put everything back that wasn't changed when the loop ends, also when it ends early, and wait until it's
   * there. If looking could lose or move a dead letter, throw instead, before taking any.
   *
   * Throw if reading fails part way, or if the broker doesn't answer while they're put back, as the changes before may not
   * have lasted either. One message with headers that nobody expects must never stop it.
   * @param options what the bus looks for
   * @returns the dead letters, in a stable order if the broker has one
   */
  read(
    options: TransportReadDeadLettersOptions
  ): AsyncIterable<TransportDeadLetter>

  /**
   * Puts a dead letter in this transport's own service queue, and removes it from the dead letter queue. The copy keeps its
   * body, attributes, headers and `messageId`, without the `bus-failure` header, and starts with no failed attempts.
   *
   * The copy has to be stored before the dead letter is removed, unless both happen at once. Then a crash can repeat
   * it, but not lose it. Never send it to an address read from the message, by the transport or by the broker.
   * @param deadLetter what `read()` yielded, while its loop hasn't ended
   * @returns whether it was replayed: `false` if it's gone, such as because someone else replayed it
   * @throws EndpointNotFound if the service queue doesn't exist. The dead letter must still be there.
   * @throws DeadLetterUnchangedError if it's certain that nothing was changed, such as when a permission is missing. After
   * any other error, the bus says that the dead letter may be in both queues.
   */
  replay(deadLetter: TransportDeadLetter): Promise<boolean>

  /**
   * Deletes a dead letter
   * @param deadLetter what `read()` yielded, while its loop hasn't ended
   * @returns whether it was deleted: `false` if it's gone
   * @throws DeadLetterUnchangedError if it's certain that it wasn't deleted
   */
  remove(deadLetter: TransportDeadLetter): Promise<boolean>
}

/**
 * A transport adapter interface that enables the service bus to use a messaging technology.
 */
export interface Transport<TransportMessageType = {}> {
  /**
   * The name of the endpoint the bus runs as, which is the name of the queue it receives from. It identifies the
   * service, for example in failure metadata or when deduplicating messages, so it should be stable across restarts
   * and the same on every instance of the service. A send-only transport that isn't configured with a queue may
   * return `''`.
   * @example order-booking-service
   */
  readonly endpointName: string

  /**
   * The address that replies to this endpoint are sent to. The bus stamps it on every message it sends, unless it's
   * send-only, as the `replyTo` attribute, and `ctx.reply()` passes it to the replying transport's `sendToAddress()`.
   * It must reach this endpoint's queue from any service the endpoint talks to, so a transport whose queue names
   * aren't enough to find a queue, such as SQS with queues in other accounts or regions, returns a full address such
   * as the queue URL. Leave it out to use `endpointName`.
   * @default endpointName
   * @example https://sqs.us-east-1.amazonaws.com/123456789012/order-booking-service
   */
  readonly returnAddress?: string | undefined

  /**
   * Whether each message goes through a topic or exchange of its own, which must exist before it's sent. `provision()`
   * then warns when the bus doesn't know which messages it sends.
   * @default false
   */
  readonly hasMessageTopics?: boolean | undefined

  /**
   * Lets an operator list, replay and remove this transport's dead letters, with `bus failed --source dead-letters` or the
   * bus. Leave it out if the transport can't do that.
   */
  readonly deadLetters?: TransportDeadLetters | undefined

  /**
   * Publishes an event to the underlying transport. This is generally done to a topic or some other
   * mechanism that consumers can subscribe themselves to
   * @param event A domain event to be published
   * @param messageOptions Options that control the behaviour around how the message is sent and
   * additional information that travels with it.
   * @param sendOptions How to send this message, such as the native headers set by outgoing middleware
   * @throws TransportHeaderReserved if a header in `sendOptions` has a name the transport uses itself
   * @throws MessageNotSendable if the broker would refuse the message, however often it's sent
   */
  publish<TEvent extends Event>(
    event: TEvent,
    messageOptions?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void>

  /**
   * Sends a command to the underlying transport. This is generally done to a topic or some other
   * mechanism that consumers can subscribe themselves to
   * @param command A domain command to be sent
   * @param messageOptions Options that control the behaviour around how the message is sent and
   * additional information that travels with it.
   * @param sendOptions How to send this message, such as the native headers set by outgoing middleware
   * @throws TransportHeaderReserved if a header in `sendOptions` has a name the transport uses itself
   * @throws MessageNotSendable if the broker would refuse the message, however often it's sent
   */
  send<TCommand extends Command>(
    command: TCommand,
    messageOptions?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void>

  /**
   * Sends a message straight to the queue at a return address, bypassing the topics or exchanges that `send()` and
   * `publish()` route by, so the message isn't delivered through any subscription and only that queue receives it.
   * The bus calls it for `ctx.reply()`, with the return address (`replyTo` attribute) of the message being handled.
   *
   * Write the message and its attributes as `send()` does, including `replyTo`, so the receiving transport reads
   * it like any other message. It arrives even if the receiving bus has no handler for it, and that bus' recoverability
   * policy then retries and dead-letters it.
   * @param address the return address to send to, which is the `returnAddress` (or `endpointName`) of the
   * transport that reads the queue
   * @param message the command or event to send
   * @param messageAttributes Options that control the behaviour around how the message is sent and additional
   * information that travels with it
   * @param sendOptions How to send this message, such as the native headers set by outgoing middleware
   * @throws TransportHeaderReserved if a header in `sendOptions` has a name the transport uses itself
   * @throws MessageNotSendable if the broker would refuse the message, however often it's sent
   * @throws EndpointNotFound if the transport finds there's no queue at `address`, which retrying can't fix
   * @throws ReturnAddressInvalid if `address` isn't one the transport sends to, which retrying can't fix. Check it
   * here as well as in `resolveReturnAddress()`, before making any request.
   * @example
   * await transport.sendToAddress('orders-service', CreditChecked({ orderId: 'order-1', approved: true }), attributes)
   */
  sendToAddress(
    address: string,
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void>

  /**
   * Checks the return address of a message being replied to, and returns the address to send the reply to.
   * `ctx.reply()` calls it before the outgoing middleware runs and the reply is buffered or stored. In a handler, its
   * error fails the message being handled once the handlers finish, and `reply()` doesn't reject. The bus uses the returned address from then on: it's the `destination` middleware sees, what
   * the outbox stores, and what `sendToAddress()` is called with, maybe by another bus that shares the persistence.
   *
   * Whoever sent the message chose the address, so implement it when an address could reach something other than a
   * queue, and check again in `sendToAddress()`. Without it, the return address is used as it is. It's synchronous,
   * so that a reply a handler doesn't await is still buffered before the handler resolves.
   * @param address the return address (`replyTo` attribute) of the message being replied to
   * @returns the address to send the reply to. `sendToAddress()` must accept it.
   * @throws ReturnAddressInvalid if the transport doesn't send to addresses like it
   * @example
   * resolveReturnAddress(address: string): string {
   *   if (!QUEUE_NAME.test(address)) {
   *     throw new ReturnAddressInvalid('MyTransport', 'The return address must be the name of a queue.')
   *   }
   *   return address
   * }
   */
  resolveReturnAddress?(address: string): string

  /**
   * Checks that the broker would take a message. The bus calls it for every `send()`, `publish()` and
   * `reply()`, delayed or not, after the outgoing middleware and before the message is buffered in a handler's outbox,
   * stored or sent. The caller's `send()` rejects with its error, or in a handler, the message being handled fails with
   * it once the handlers finish. Otherwise, a message the broker always refuses can be stored, and is then retried
   * for ever, while the message being handled counts as handled.
   *
   * Refuse only what the broker refuses however often it's sent, such as an attribute whose name or size it doesn't
   * allow. A message inherits the correlation id and sticky attributes of the message being handled, whose sender chose
   * them, so check whatever a queue can hold that a send can't. A transport that writes headers natively should check
   * their names too. Check again in `send()`, `publish()` and `sendToAddress()`, which may be called directly, or by
   * another bus that shares the persistence. The simplest way is one function that writes the headers and throws, which the
   * sends and this all call. Leave this empty if there's nothing the broker refuses.
   *
   * It's synchronous, so that a send a handler doesn't await is still buffered before the handler resolves. Read any
   * limit you need from the broker in `connect()` or `initialize()`, and keep it. It runs for every message, so keep it
   * cheap, and don't change what it's given.
   * @param outgoing the message, its attributes and headers, and for a reply, the address it's sent to
   * @throws MessageNotSendable if the broker would refuse the message, however often it's sent
   * @throws TransportHeaderReserved if a header has a name the transport uses itself
   * @example
   * assertSendable({ message, attributes, headers }: TransportOutgoingMessage): void {
   *   const size = sizeOf(this.toNativeHeaders(attributes, headers))
   *   if (size > MAX_HEADERS) {
   *     throw new MessageNotSendable(
   *       message.$name,
   *       'MyTransport',
   *       `its headers and attributes are ${size} bytes, and the most is ${MAX_HEADERS}`
   *     )
   *   }
   * }
   */
  assertSendable(outgoing: TransportOutgoingMessage): void

  /**
   * Moves a message to the dead letter queue and removes it from the service queue, so it isn't handled again. The
   * bus calls it when its recoverability policy dead-letters a message, or a handler called `failMessage()`, instead
   * of `deleteMessage()` or `returnMessage()`.
   *
   * Write `failure` on the dead-lettered copy as one header named `bus-failure` (`FAILURE_HEADER`), serialized with
   * `toFailureHeader()`, keeping the message's other headers and attributes. A transport should reserve that name, so
   * `assertSendable` rejects it.
   *
   * It must take any message that was read, including one `returnMessage()` refused with `MessageNotSendable`, although
   * the header makes the message larger. When the copy would be too large, shorten the failure first, such as by leaving
   * out the error's stack, then leave out headers a replay doesn't need. Never refuse the message for what it holds: the bus
   * has nothing else to call for it, so it would be delivered again and fail in the same way.
   *
   * With `leaseMs`, the lease can have ended before this is called, and another receiver may have the message. Then change
   * nothing, copy nothing, and let the next delivery decide, or each receiver would add a dead letter. The same goes for
   * `returnMessage()`. Throw if the message is still to be dead-lettered, so that the bus reports it as not settled, or
   * return if another receiver certainly has it or has settled it. Only copy it anyway if nothing else would ever end its
   * deliveries. `transportLeaseTests` checks this.
   * @param transportMessage the message to dead-letter, as it was read from the queue
   * @param failure why and where it failed
   */
  fail(
    transportMessage: TransportMessage<TransportMessageType>,
    failure: MessageFailure
  ): Promise<void>

  /**
   * Fetch the next message from the underlying queue. If there are no messages, then `undefined`
   * should be returned.
   *
   * The bus calls it again as soon as it has handled a message, and from as many loops at once as its concurrency
   * (`withConcurrency()`), so concurrent calls must each return a different message. It can wait for a message to
   * arrive, but not forever, and `stop()` must end the wait.
   *
   * Never throw for a message that can't be parsed, or whose attributes can't, since it would be delivered again and
   * fail in the same way. Move it to the dead letter queue with a failure from `createMessageFailure()`, as `fail()`
   * does, and return `undefined`.
   *
   * Return a new `TransportMessage` object for each delivery, including each retry of a message that was returned to
   * the queue. The bus freezes it while it's handled, and container adapters scope what they resolve to it.
   *
   * @returns The message construct from the underlying transport, that includes both the raw message envelope
   * plus the contents or body that contains the `@node-ts/bus-messages` message.
   */
  readNextMessage(): Promise<TransportMessage<TransportMessageType> | undefined>

  /**
   * Removes a message from the underlying transport. This will be called once a message has been
   * successfully handled by any of the message handling functions.
   * @param message The message to be removed from the transport
   */
  deleteMessage(message: TransportMessage<TransportMessageType>): Promise<void>

  /**
   * Returns a message to the queue to be handled again after `delay`, counting one more failed attempt. The bus calls
   * it when handling the message failed and its recoverability policy decided to retry it. The transport doesn't
   * decide when a message has run out of attempts; the bus does, and calls `fail()` instead.
   *
   * The next time the message is read, its `failedAttempts` must be one more than it was, and its `abandonedDeliveries` 0
   * if the transport reports that. A delay the transport can't honour exactly, such as below SQS's one second
   * resolution, is rounded to the nearest it supports.
   *
   * A transport that retries by sending a copy may find that the broker would refuse it however often it's sent, such
   * as when the copy's headers would be too large. Leave the message as it is and throw `MessageNotSendable`: the bus
   * then calls `fail()` with the error the message was to be retried for. Any other error leaves the message to be
   * delivered again by the broker.
   *
   * With `leaseMs`, leave a message whose lease has ended as it is, like `fail()`: another receiver may have it.
   * @param message The message to be returned to the queue for reprocessing
   * @param delay how long to wait before the message can be read again, in milliseconds
   * @throws MessageNotSendable if the broker would refuse the retry however often it's tried. The message must still be
   * there for `fail()`.
   */
  returnMessage(
    message: TransportMessage<TransportMessageType>,
    delay: Milliseconds
  ): Promise<void>

  /**
   * Puts a message back in the queue for `delay`, unhandled. Both `failedAttempts` and `abandonedDeliveries` must be the
   * same when it's next read. The bus calls it for a message whose next abandoned delivery would be its last, while it
   * gives another one its last attempt. If that one stops the process, this one isn't abandoned with it. It also calls it
   * for a message that starts a workflow whose key is held by a transaction that hasn't ended, and at shutdown.
   *
   * Implement it if the transport reports `abandonedDeliveries`. Without it, a message's last attempt isn't isolated from
   * others, and waiting for a key counts as a failed attempt.
   * @param message the message to put back
   * @param delay how long to wait before the message can be read again, in milliseconds
   */
  setAside?(
    message: TransportMessage<TransportMessageType>,
    delay: Milliseconds
  ): Promise<void>

  /**
   * How long the transport holds a message for its receiver, from when it's read or renewed, before it delivers it again.
   * Leave it `undefined` if the message is held for as long as the connection is, or if it isn't known. The bus reads it
   * for each message, once that's been read from the queue.
   *
   * While a message is handled, the bus calls `renewLease()` every third of it, for up to `withMaxLeaseRenewal()`. It
   * aborts `ctx.signal` when the message is about to be delivered again.
   * @default undefined
   */
  readonly leaseMs?: Milliseconds | undefined

  /**
   * Holds a message that's being handled for another `leaseMs` from now, without changing how often it was delivered or
   * failed. Implement it with `leaseMs`. A message is then only delivered again while it's handled if its process stops, or
   * the maximum is reached.
   *
   * The bus doesn't wait for it before it calls `deleteMessage()`, `returnMessage()`, `setAside()` or `fail()`, or before it
   * calls it again. So make sure that one that arrives late changes nothing, such as by checking a receipt that settling
   * the message removes. If the broker can't check that, have `returnMessage()` wait for the renewal first.
   * @param message the message, as it was read from the queue
   * @returns true if it's held for `leaseMs` from when this was called. False only if this receiver certainly doesn't hold
   * it any more, such as when another has it: the bus then stops asking.
   * @throws any error if it isn't known. The bus tries again after a third of the lease.
   * @example
   * async renewLease({ raw }: TransportMessage<MyMessage>): Promise<boolean> {
   *   const { rowCount } = await this.pool.query(
   *     'update messages set visible_at = clock_timestamp() + $3 * interval \'1 ms\' where id = $1 and receipt = $2',
   *     [raw.id, raw.receipt, this.leaseMs]
   *   )
   *   return rowCount === 1
   * }
   */
  renewLease?(message: TransportMessage<TransportMessageType>): Promise<boolean>

  /**
   * Says what the transport knows of its connection, for `bus.health()`. It mustn't ask the broker, wait or throw, since
   * health probes call it. Give a fixed text as `reason`, never an error's, which can quote a host or user. An error's
   * `code` can be given as it is: the bus leaves out one with anything but letters, digits, `_`, `.` and `-`.
   *
   * Return:
   * - `down` as soon as the connection is lost, or a request has had no answer for too long, and until the broker
   *   answers again. Leave `since` at when that began, whatever is tried meanwhile: the bus is only unhealthy after
   *   5 seconds. Return it too from `start()` until the first read or consumer is accepted, since the bus isn't ready
   *   before that.
   * - `failed` only if the transport has given up, so that nothing but a new process helps. It fails liveness probes.
   *   Never return it because the bus is stopping.
   * - `up` otherwise. A read that waits for a message is no reason not to.
   * - `unknown` if it can't tell, such as before it's connected.
   *
   * With `answeredAt`, give when the queue was last read or consumed from. A bus whose first probe comes during an outage
   * is then still known to have been ready.
   *
   * The bus also counts the calls of `readNextMessage()` that reject. Without this method, that's all it goes by: an
   * outage in which reads wait rather than reject isn't seen.
   * @returns the state of the connection
   * @example
   * connectionHealth(): ConnectionHealth {
   *   return this.lostAt
   *     ? { status: 'down', since: this.lostAt, reason: 'Lost the connection to the broker' }
   *     : { status: 'up' }
   * }
   */
  connectionHealth?(): ConnectionHealth

  /**
   * Gives the transport the logger factory and message serializer of the bus it belongs to. The bus calls it once, from
   * `build()`, before anything else.
   * @param coreDependencies what the transport needs from its bus
   */
  prepare(coreDependencies: CoreDependencies): void

  /**
   * An optional function that will be called on startup. This gives a chance for the transport
   * to establish any connections to the underlying infrastructure.
   *
   * If it rejects, it must leave no connection open. The bus calls it again when the application calls `initialize()`,
   * `provision()` or `prune()` again, so it may then succeed. It isn't called again once it has resolved.
   *
   * The bus calls `connect()`, `initialize()`, `provision()`, `prune()`, `start()` and `stop()` one at a time. Only
   * `dispose()` can be called while one of them is in progress.
   */
  connect?(options: TransportConnectionOptions): Promise<void>

  /**
   * An optional method called on the transport when it should start consuming messages. If it rejects, it must not leave
   * anything started. The bus may call it again.
   */
  start?(): Promise<void>

  /**
   * An optional method called on the transport when it should no longer consume messages, if `start()` resolved. End the calls to
   * `readNextMessage()` that are waiting, which return `undefined`, and give back to the queue what was received but not
   * read. If its queue may be gone, so that it can't be given back, dead-letter it, and log it if that fails too.
   *
   * Keep the connection open: the messages being handled finish after it's called, so `deleteMessage()`,
   * `returnMessage()`, `fail()` and the sends still have to work until `dispose()`. The bus may also be started again.
   */
  stop?(): Promise<void>

  /**
   * An optional function that will be called when the service bus is starting, after `connect()`. It must not
   * create anything: when `verifyResources` is set, it checks the queues, topics and subscriptions the bus needs
   * exist, with read-only calls, and throws `ResourcesNotProvisioned` naming each one that's missing.
   * @param options the messages the bus handles, and whether to check its resources
   * @throws ResourcesNotProvisioned if `verifyResources` is set and a resource the bus needs doesn't exist
   */
  initialize?(options: TransportInitializationOptions): Promise<void>

  /**
   * Finds which messages have no topic or exchange, with read-only calls that create and send nothing. The bus calls it
   * after `initialize()`, also when it only sends, if it's configured with
   * `withResourceVerification({ sentMessages: true })`, and then doesn't start if any is missing. A transport with
   * `hasMessageTopics` that doesn't implement it can't be used with that option.
   * @param messageNames the `$name` of every message that `provision()` creates a topic or exchange for
   * @returns a description of each topic or exchange that doesn't exist. Reject with an error of the transport's own when
   * the service isn't allowed to check one, since it isn't known then whether it's missing.
   * @example
   * const missing = await transport.findMissingMessageTopics(['orders/order-placed'])
   * // ['SNS topic arn:aws:sns:us-east-1:123456789012:orders-order-placed']
   */
  findMissingMessageTopics?(messageNames: string[]): Promise<string[]>

  /**
   * Creates everything the bus needs on the broker, such as its queue, dead letter queue, a topic or exchange for
   * each message, the subscriptions of its queue and the queue's access policy. It's run with deploy credentials
   * by `bus.provision()` (and `bus provision` from @node-ts/bus-cli), or when the bus initializes if it's
   * configured with `withAutoProvision()`, after `connect()` unless it's a dry run.
   *
   * It must be idempotent: running it again, or from several processes at once, leaves what exists as it is
   * and creates what's missing.
   * @param options the messages the bus handles and sends, and whether it's a dry run
   * @returns what the transport provisions, and the permissions it needs at runtime
   * @example
   * const plan = await transport.provision({
   *   handledMessageNames: ['orders/place-order'],
   *   topicIdentifiers: [],
   *   messageNames: ['orders/place-order', 'orders/order-placed'],
   *   sendOnly: false,
   *   sendsAnyMessage: false,
   *   dryRun: true
   * })
   */
  provision?(options: TransportProvisionOptions): Promise<ProvisioningPlan>

  /**
   * Finds the subscriptions or bindings of the service queue to topics or exchanges the bus no longer handles, such
   * as after a handler was removed, and with `apply`, removes them. It's run with deploy credentials by
   * `bus.prune()` (and `bus prune` from @node-ts/bus-cli), after `connect()`, once a new version of a service is
   * rolled out, since the old version still needs them until then.
   *
   * Only consider what's attached to the bus' own queue, never another service's, and only what's shaped like what
   * `provision()` creates. Never delete topics, exchanges or queues: other services may still send to them. List
   * first, and unless `allowMissing` is set, throw `PruneResourcesMissing` when a subscription or binding the bus
   * needs isn't there, since the bus may then be configured for another environment. With
   * `apply`, try to remove every resource even when one fails, and return the failures in `failed` rather than
   * throwing, so the caller learns exactly what was removed.
   * @param options the messages the bus handles, whether to remove what's found, and what may be removed
   * @returns what the transport found, removed and failed to remove
   * @throws PruneResourcesMissing if a subscription or binding in `keep` is missing, or one the bus needs is and
   * `allowMissing` isn't set
   * @example
   * const plan = await transport.prune({
   *   handledMessageNames: ['orders/place-order'],
   *   topicIdentifiers: [],
   *   messageNames: ['orders/place-order', 'orders/order-placed'],
   *   apply: false,
   *   keep: [],
   *   allowMissing: false
   * })
   */
  prune?(options: TransportPruneOptions): Promise<PruningPlan>

  /**
   * An optional function that closes what the transport opened, such as its connections. The bus calls it from
   * `bus.dispose()`, after `stop()` if the bus was started. It's also called on a bus that was never initialized, or only
   * provisioned.
   *
   * It's normally the last call, once nothing else is in progress. But the bus only waits so long for a broker to answer.
   * After that it aborts `options.signal`, and calls this even while another method is, such as `connect()` or
   * `deleteMessage()`. Destroy the connections then, so that everything waiting on them rejects and the process can end.
   * Keep waiting only if closing would lose messages that nothing else would send, and log why.
   *
   * If it rejects, it's called again when the bus is disposed again. Once it has resolved, calling it again must do
   * nothing rather than throw. Code that still holds the bus can also send after it, which reaches the transport: reject
   * the send if the connection it needs is closed, and don't open another.
   * @param options the signal that ends the time to close cleanly
   * @example
   * async dispose({ signal }: DisposeOptions): Promise<void> {
   *   await closeOrDestroy(
   *     async () => this.client.close(),
   *     () => this.client.destroy(),
   *     signal
   *   )
   * }
   */
  dispose?(options: DisposeOptions): Promise<void>
}
