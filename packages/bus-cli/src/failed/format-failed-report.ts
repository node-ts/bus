import {
  StoredFailedChangeReport,
  StoredFailedListReport,
  StoredFailedMessage
} from './failed-report'

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu

/**
 * Escapes what could move the cursor or hide text in a terminal, since ids and errors can hold what others chose
 */
const printable = (text: string): string =>
  text.replace(CONTROL_CHARACTERS, character =>
    character
      .split('')
      .map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('')
  )

/**
 * Writes a report as JSON, with the characters that JSON leaves in but a terminal may act on escaped too
 */
export const toJson = (report: StoredFailedListReport): string =>
  JSON.stringify(report, undefined, 2).split('\n').map(printable).join('\n')

const describeCount = (count: number): string =>
  `${count} parked ${count === 1 ? 'message' : 'messages'}`

const formatMessage = (message: StoredFailedMessage): string[] => [
  `  ${printable(message.id)}  ${message.kind}  ${printable(message.messageName)}`,
  `    Due ${message.dueAt}, parked ${message.parkedAt} after ${message.refusals} ${message.refusals === 1 ? 'refusal' : 'refusals'}`,
  `    ${printable(message.error.name)}: ${printable(message.error.message)}`
]

const formatMessages = (messages: StoredFailedMessage[]): string[] =>
  messages.flatMap(message => ['', ...formatMessage(message)])

/**
 * Writes the report of `bus failed list` for people to read
 * @param modulePath the module the bus came from
 */
export const formatListReport = (
  { messages, more }: StoredFailedListReport,
  modulePath: string
): string => {
  if (messages.length === 0) {
    return `Found no parked messages in the persistence of the bus in ${modulePath}.`
  }
  return [
    `Found ${describeCount(messages.length)} in the persistence of the bus in ${modulePath}${more ? ', and there are more. Raise --limit to see them' : ''}:`,
    ...formatMessages(messages)
  ].join('\n')
}

/**
 * Writes what `bus failed replay` or `bus failed remove` is about to change, or with `--dry-run`, would change
 */
export const formatBeforeChange = (
  { action, messages, dryRun, notFound, more }: StoredFailedChangeReport,
  modulePath: string
): string => {
  const doing = action === 'replay' ? 'Replaying' : 'Removing'
  return [
    dryRun
      ? `Would ${action} ${describeCount(messages.length)} of the bus in ${modulePath}. Nothing was changed.`
      : `${doing} ${describeCount(messages.length)} of the bus in ${modulePath}:`,
    ...formatMessages(messages),
    ...(action === 'remove' && messages.length
      ? [
          '',
          "A removed message is never sent. If one is a workflow's timeout, the workflow never gets it."
        ]
      : []),
    ...(dryRun ? formatRest({ notFound, more }) : [])
  ].join('\n')
}

/**
 * Writes what `bus failed replay` or `bus failed remove` changed
 */
export const formatAfterChange = (report: StoredFailedChangeReport): string => {
  const { action, changed } = report
  const isReplay = action === 'replay'
  return [
    `${isReplay ? 'Replayed' : 'Removed'} ${describeCount(changed.length)}.${
      isReplay && changed.length
        ? ` ${changed.length === 1 ? 'It is' : 'They are'} due now, but not sent yet: a started bus that sends stored messages does that. List the parked messages again later to see whether any was refused again.`
        : ''
    }`,
    ...formatRest(report)
  ].join('\n')
}

const formatRest = ({
  notFound,
  more
}: Pick<StoredFailedChangeReport, 'notFound' | 'more'>): string[] => [
  ...(notFound.length
    ? [
        '',
        `Left as they are, since they aren't parked, or something else is changing them: ${notFound.map(printable).join(', ')}`
      ]
    : []),
  ...(more
    ? [
        '',
        'More messages are parked. Check that these are sent before you replay those.'
      ]
    : [])
]
