import {
  DeadLetterChangeReport,
  DeadLetterListReport,
  DeadLetterMessage,
  OtherDeadLettersReport
} from './dead-letter-report'
import { printable } from './format-failed-report'

/**
 * How many other services are named. A sender can make up any number of them.
 */
const MAX_OTHERS = 20

const describeCount = (count: number): string =>
  `${count} dead ${count === 1 ? 'letter' : 'letters'}`

const formatMessage = ({
  id,
  messageId,
  messageName,
  failedAt,
  failedAttempts,
  error
}: DeadLetterMessage): string[] => [
  '',
  `  ${printable(id)}  ${messageName === undefined ? 'a message that has no name' : printable(messageName)}`,
  `    ${[
    failedAt === undefined
      ? "Doesn't say when it failed"
      : `Failed ${failedAt}`,
    ...(failedAttempts === undefined
      ? []
      : [
          `after ${failedAttempts} ${failedAttempts === 1 ? 'attempt' : 'attempts'}`
        ])
  ].join(
    ' '
  )}${messageId === undefined ? '' : `, messageId ${printable(messageId)}`}`,
  `    ${
    error
      ? [error.name, error.message]
          .filter(text => text !== undefined)
          .map(printable)
          .join(': ')
      : "Doesn't say why it failed. The broker may have moved it itself"
  }`
]

/**
 * Counts what was left alone, for each service
 */
const formatOthers = (others: OtherDeadLettersReport[]): string => {
  const known = others.filter(({ endpoint }) => endpoint !== undefined)
  const sum = (counted: OtherDeadLettersReport[]) =>
    counted.reduce((total, { count }) => total + count, 0)
  const unknown = sum(others) - sum(known)
  const rest = sum(known.slice(MAX_OTHERS))
  return [
    ...known
      .slice(0, MAX_OTHERS)
      .map(({ endpoint, count }) => `${count} of ${printable(endpoint!)}`),
    ...(rest ? [`${rest} of other services`] : []),
    ...(unknown
      ? [
          `${unknown} that ${unknown === 1 ? "doesn't say whose it is" : "don't say whose they are"}`
        ]
      : [])
  ].join(', ')
}

const formatIncomplete = (incomplete: boolean): string[] =>
  incomplete
    ? [
        '',
        'There may be more: someone else was looking at the dead letters too, or their queue still hid some. Try again later.'
      ]
    : []

/**
 * Says what was left alone, and what may not have been seen
 */
const formatRest = ({
  others,
  more,
  incomplete
}: DeadLetterListReport): string[] => [
  ...(others.length
    ? [
        '',
        `Left alone${more ? ', of those it looked at' : ''}: ${formatOthers(others)}`
      ]
    : []),
  ...formatIncomplete(incomplete)
]

/**
 * Writes the report of `bus failed list` for people to read
 */
export const formatDeadLetterList = (report: DeadLetterListReport): string => {
  const { endpoint, messages, more } = report
  return [
    messages.length
      ? `Found ${describeCount(messages.length)} of ${printable(endpoint)}${more ? ', and there are more. Raise --limit to see them' : ''}:`
      : `Found no dead letters of ${printable(endpoint)}.`,
    ...messages.flatMap(formatMessage),
    ...formatRest(report)
  ].join('\n')
}

/**
 * Writes what `bus failed replay` or `bus failed remove` is about to change, or with `--dry-run`, would change
 */
export const formatBeforeDeadLetterChange = (
  report: DeadLetterChangeReport
): string => {
  const { action, endpoint, messages, dryRun, more } = report
  const count = `${describeCount(messages.length)} of ${printable(endpoint)}`
  return [
    dryRun
      ? `Would ${action} ${count}. Nothing was changed.`
      : `${action === 'replay' ? 'Replaying' : 'Removing'} ${count}:`,
    ...messages.flatMap(formatMessage),
    ...formatRest(report),
    ...(dryRun ? formatNotFound(report) : []),
    ...(dryRun && more ? ['', 'There are more than these.'] : [])
  ].join('\n')
}

/**
 * Writes what `bus failed replay` or `bus failed remove` changed
 */
export const formatAfterDeadLetterChange = (
  report: DeadLetterChangeReport
): string => {
  const { action, endpoint, messages, changed, notFound, inDoubt } = report
  const { more, incomplete } = report
  const isReplay = action === 'replay'
  const queue = printable(endpoint)
  const isDone = (id: string) =>
    id === inDoubt || changed.includes(id) || notFound.includes(id)
  const ids = messages.map(({ id }) => id)
  const left = new Set(ids.filter(id => !isDone(id))).size
  const shared = changed.filter(id => ids.indexOf(id) !== ids.lastIndexOf(id))
  return [
    `${isReplay ? 'Replayed' : 'Removed'} ${describeCount(changed.length)}.${
      isReplay && changed.length
        ? ` ${changed.length === 1 ? 'It is' : 'They are'} in the queue ${queue}, and a started service has to read that. List the dead letters again later to see whether any failed again. If the bus uses withOutbox(), it skips one that it had already handled.`
        : ''
    }`,
    ...(inDoubt === undefined
      ? []
      : [
          '',
          isReplay
            ? `In doubt: ${printable(inDoubt)}. It may be in the queue ${queue} already, and still be a dead letter too.`
            : `In doubt: ${printable(inDoubt)}. It may be removed or not.`
        ]),
    ...formatNotFound(report),
    ...(shared.length
      ? [
          '',
          `Several dead letters are the same, and have one id. Only one of each was ${isReplay ? 'replayed' : 'removed'}, so run it again for the others: ${shared.map(printable).join(', ')}`
        ]
      : []),
    ...(left > 0
      ? [
          '',
          `Stopped before the other ${left}, which ${left === 1 ? 'is still a dead letter' : 'are still dead letters'}. The broker can take a while to show ${left === 1 ? 'it' : 'them'} again.`
        ]
      : []),
    ...(more
      ? [
          '',
          'There are more dead letters. Check that these are handled before you replay those.'
        ]
      : []),
    ...formatIncomplete(incomplete)
  ].join('\n')
}

const formatNotFound = ({
  notFound,
  incomplete
}: DeadLetterChangeReport): string[] =>
  notFound.length
    ? [
        '',
        `${
          incomplete
            ? "Not found, so not changed. That doesn't mean that they're gone, since someone else may be holding them"
            : "Not changed, since they're gone or aren't of this service"
        }: ${notFound.map(printable).join(', ')}`
      ]
    : []
