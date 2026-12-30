import type { BusInstance } from '@node-ts/bus-core'
import { resolve } from 'node:path'
import { describeError } from '../../bus-command'
import { findModuleSource } from './find-module-source'
import {
  SentMessage,
  SentMessageFinder,
  SentMessages
} from './sent-message-finder'

/**
 * What came of comparing the messages a bus' code sends with those the bus knows
 */
export type SentMessageCheck =
  | {
      /**
       * The messages that are sent, but that the bus wasn't told about, so they have no topic or exchange
       */
      unknown: SentMessage[]
    }
  | {
      /**
       * Why there was nothing to compare
       */
      notChecked: string

      /**
       * Whether something went wrong, rather than that the code can't be checked
       */
      hasFailed: boolean
    }

const UNDECIDED: Record<
  Extract<SentMessages, { undecided: string }>['undecided'],
  string
> = {
  'export-not-found':
    "the bus configuration's source doesn't export it by that name",
  'several-buses':
    "its code configures more than one bus, so it can't be told which of them sends a message"
}

/**
 * Finds the messages that the code of a bus sends, but that `provision()` creates no topic or exchange for. It only
 * reads the module's TypeScript source, and what goes wrong as it does is returned rather than thrown.
 * @param bus the bus that was built from the module
 * @param modulePath the path of the module, or of its source
 * @param exportName the export that the bus came from
 * @param cwd the directory paths are relative to
 * @throws what `bus.provision()` would, if the bus' workflows can't be registered
 */
export const checkSentMessages = async (
  bus: BusInstance,
  modulePath: string,
  exportName: string,
  cwd: string
): Promise<SentMessageCheck> => {
  // The module may use a bus-core that's older than this package
  if (typeof bus.getProvisionedMessageNames !== 'function') {
    return {
      notChecked:
        'its @node-ts/bus-core is too old. Upgrade it to the version released with this command, or later',
      hasFailed: false
    }
  }
  const knownNames = await bus.getProvisionedMessageNames()
  if (!knownNames) {
    return { unknown: [] }
  }
  try {
    const source = findModuleSource(resolve(cwd, modulePath))
    if (!source) {
      return {
        notChecked: `the TypeScript source of ${modulePath} wasn't found. Run this where the source and its tsconfig.json are, and if they still aren't found, pass the source file with --source`,
        hasFailed: false
      }
    }
    const { typeScript, project, fileName } = source
    const { ts } = typeScript
    // Only the module and what it imports, with the project's global types, is much faster than the whole project
    const program = ts.createProgram({
      rootNames: [
        fileName,
        ...project.parsed.fileNames.filter(name => /\.d\.[mc]?ts$/.test(name))
      ],
      options: project.options,
      projectReferences: project.parsed.projectReferences
    })
    const sent = new SentMessageFinder(ts, program, cwd).find(
      fileName,
      exportName
    )
    if ('undecided' in sent) {
      return { notChecked: UNDECIDED[sent.undecided], hasFailed: false }
    }
    const known = new Set(knownNames)
    return { unknown: sent.messages.filter(({ name }) => !known.has(name)) }
  } catch (error) {
    return { notChecked: describeError(error), hasFailed: true }
  }
}

/**
 * Describes the messages a bus wasn't told about, with where each is sent and how to fix it
 */
export const describeUnknownMessages = (messages: SentMessage[]): string => {
  const isOne = messages.length === 1
  const width = Math.max(...messages.map(({ name }) => name.length))
  return [
    `The bus sends ${isOne ? "a message it wasn't" : `${messages.length} messages it wasn't`} told about, so no topic or exchange is provisioned for ${isOne ? 'it, and sending it' : 'them, and sending them'} fails:`,
    ...messages.map(
      ({ name, sentAt }) =>
        `  ${name.padEnd(width)}  ${sentAt.slice(0, MAX_LOCATIONS).join(', ')}${sentAt.length > MAX_LOCATIONS ? ` and ${sentAt.length - MAX_LOCATIONS} more` : ''}`
    ),
    `Add ${isOne ? 'it' : 'them'} to withSentMessages() where the bus is configured.`
  ].join('\n')
}

/**
 * How many of the places a message is sent are shown
 */
const MAX_LOCATIONS = 3
