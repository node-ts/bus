import {
  FailedChangeReport,
  FailedListReport,
  FailedReportMessage
} from './failed-report'

const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu

/**
 * Escapes what could move the cursor or hide text in a terminal, since ids and errors can hold what others chose
 */
const printable = (text: string): string =>
  text.replace(
    CONTROL_CHARACTERS,
    character => `\\u${character.codePointAt(0)!.toString(16).padStart(4, '0')}`
  )

const describeCount = (count: number): string =>
  `${count} parked ${count === 1 ? 'message' : 'messages'}`

const formatMessage = (message: FailedReportMessage): string[] => [
  `  ${printable(message.id)}  ${message.kind}  ${printable(message.messageName)}`,
  `    Due ${message.dueAt}, parked ${message.parkedAt} after ${message.refusals} ${message.refusals === 1 ? 'refusal' : 'refusals'}`,
  `    ${printable(message.error.name)}: ${printable(message.error.message)}`
]

const formatMessages = (messages: FailedReportMessage[]): string[] =>
  messages.flatMap(message => ['', ...formatMessage(message)])

/**
 * Writes the report of `bus failed list` for people to read
 * @param modulePath the module the bus came from
 */
export const formatListReport = (
  { messages, more }: FailedListReport,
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
  { action, messages, dryRun, notFound, more }: FailedChangeReport,
  modulePath: string
): string => {
  const doing = action === 'replay' ? 'Replaying' : 'Removing'
  return [
    dryRun
      ? `Would ${action} ${describeCount(messages.length)} of the bus in ${modulePath}. Nothing was changed.`
      : `${doing} ${describeCount(messages.length)} of the bus in ${modulePath}:`,
    ...formatMessages(messages),
    ...(dryRun ? formatRest({ action, notFound, more }) : [])
  ].join('\n')
}

/**
 * Writes what `bus failed replay` or `bus failed remove` changed
 */
export const formatAfterChange = (report: FailedChangeReport): string => {
  const { action, changed } = report
  const them = changed.length === 1 ? 'It is' : 'They are'
  const outcome =
    action === 'replay'
      ? ` ${them} due now, but not sent yet: a started bus that sends stored messages does that. List the parked messages again later to see whether any was refused again.`
      : ` ${them} deleted, and never sent. If one was a workflow's timeout, the workflow never gets it.`
  return [
    `${action === 'replay' ? 'Replayed' : 'Removed'} ${describeCount(changed.length)}.${changed.length ? outcome : ''}`,
    ...formatRest(report)
  ].join('\n')
}

const formatRest = ({
  action,
  notFound,
  more
}: Pick<FailedChangeReport, 'action' | 'notFound' | 'more'>): string[] => [
  ...(notFound.length
    ? [
        '',
        `Not parked, so left as they are: ${notFound.map(printable).join(', ')}`
      ]
    : []),
  ...(more
    ? ['', `More messages are parked. Run it again to ${action} those.`]
    : [])
]
