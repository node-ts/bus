import {
  DeadLetterChangeReport,
  DeadLetterListReport,
  DeadLetterMessage
} from './dead-letter-report'
import { printable } from './format-failed-report'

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
 * Says what was left alone, and what may not have been seen
 */
const formatRest = ({
  others,
  more,
  incomplete
}: DeadLetterListReport): string[] => {
  const counts = others.map(({ kind, endpoint, count }) =>
    kind === 'endpoint'
      ? `${count} of ${printable(endpoint ?? '')}`
      : kind === 'rest'
        ? `${count} of other services`
        : `${count} that ${count === 1 ? "doesn't say whose it is" : "don't say whose they are"}`
  )
  return [
    ...(counts.length
      ? [
          '',
          `Left alone${more ? ', of those it looked at' : ''}: ${counts.join(', ')}`
        ]
      : []),
    ...(incomplete
      ? [
          '',
          'There may be more: someone else was looking at the dead letters too, or their queue still hid some. Try again later.'
        ]
      : [])
  ]
}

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
  const { action, endpoint, messages, dryRun, notFound, more } = report
  const count = `${describeCount(messages.length)} of ${printable(endpoint)}`
  return [
    dryRun
      ? `Would ${action} ${count}. Nothing was changed.`
      : `${action === 'replay' ? 'Replaying' : 'Removing'} ${count}:`,
    ...messages.flatMap(formatMessage),
    ...formatRest(report),
    ...(dryRun ? formatNotFound(notFound) : []),
    ...(dryRun && more ? ['', 'There are more than these.'] : [])
  ].join('\n')
}

/**
 * Writes what `bus failed replay` or `bus failed remove` changed
 */
export const formatAfterDeadLetterChange = ({
  action,
  endpoint,
  messages,
  changed,
  notFound,
  inDoubt,
  more
}: DeadLetterChangeReport): string => {
  const isReplay = action === 'replay'
  const queue = printable(endpoint)
  const left =
    messages.length -
    changed.length -
    messages.filter(({ id }) => id === inDoubt || notFound.includes(id)).length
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
    ...formatNotFound(notFound),
    ...(left > 0
      ? [
          '',
          `Stopped before the other ${left}, which ${left === 1 ? 'is' : 'are'} as before.`
        ]
      : []),
    ...(more
      ? [
          '',
          'There are more dead letters. Check that these are handled before you replay those.'
        ]
      : [])
  ].join('\n')
}

const formatNotFound = (notFound: string[]): string[] =>
  notFound.length
    ? [
        '',
        `Not changed, since they're gone or aren't of this service: ${notFound.map(printable).join(', ')}`
      ]
    : []
