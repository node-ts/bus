import { relative, resolve } from 'node:path'
import { describeError } from '../../bus-command'
import { findModuleSource, TYPE_SCRIPT_FILE } from './find-module-source'
import { SentMessage, SentMessageFinder } from './sent-message-finder'

/**
 * Which module to read the source of
 */
export interface SentMessagesRequest {
  /**
   * The path of the module, or of its source
   */
  modulePath: string

  /**
   * The export that the bus comes from
   */
  exportName: string

  /**
   * The directory that paths are relative to
   */
  cwd: string
}

/**
 * Why the messages that code sends weren't found
 */
export enum NotFoundReason {
  /**
   * The module's source isn't there, as in an image that only has the compiled code
   */
  NoSource = 'no-source',

  /**
   * The source doesn't export the bus
   */
  NoExport = 'no-export',

  /**
   * The code can't be checked, such as when it configures several buses
   */
  CannotTell = 'cannot-tell',

  /**
   * Something went wrong, or there's too little memory
   */
  Failed = 'failed'
}

/**
 * The messages that the code of a bus sends, or why they weren't found
 */
export type FoundSentMessages =
  | { messages: SentMessage[] }
  | {
      reason: NotFoundReason

      /**
       * What to tell the user about it
       */
      description: string
    }

/**
 * Finds the messages that the code of a bus sends
 */
export type FindSentMessages = (
  request: SentMessagesRequest,
  options: {
    /**
     * Whether to try even when there may be too little memory
     */
    isRequired: boolean
  }
) => Promise<FoundSentMessages>

/**
 * Finds the messages that the code of a bus sends, by reading the TypeScript source of its module. What goes wrong is
 * returned rather than thrown. It takes a few hundred MB, or more for a large project.
 */
export const findSentMessages = ({
  modulePath,
  exportName,
  cwd
}: SentMessagesRequest): FoundSentMessages => {
  try {
    const problems: string[] = []
    const source = findModuleSource(resolve(cwd, modulePath), problem =>
      problems.push(problem)
    )
    if (!source) {
      const isSource = TYPE_SCRIPT_FILE.test(modulePath)
      return {
        // An image can have a tsconfig without the source it includes, which isn't worth a word
        reason:
          isSource && problems.length
            ? NotFoundReason.Failed
            : NotFoundReason.NoSource,
        description: [
          ...(isSource && problems.length
            ? []
            : [
                `the TypeScript source of ${modulePath} wasn't found. Run this where the source and its tsconfig.json are, and if they still aren't found, pass the source file with --entry`
              ]),
          ...problems
        ].join('. ')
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
    if (!('undecided' in sent)) {
      return sent
    }
    return sent.undecided === 'several-buses'
      ? {
          reason: NotFoundReason.CannotTell,
          description:
            "the code configures more than one bus, so it can't be told which of them sends a message"
        }
      : {
          reason: NotFoundReason.NoExport,
          description: `${relative(cwd, fileName)} has no export named ${exportName}`
        }
  } catch (error) {
    return { reason: NotFoundReason.Failed, description: describeError(error) }
  }
}
