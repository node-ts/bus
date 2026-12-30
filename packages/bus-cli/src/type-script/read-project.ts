import type * as TS from 'typescript'
import { LoadedTypeScript } from './load-type-script'

/**
 * A project's tsconfig, as the compiler reads it
 */
export interface Project {
  parsed: TS.ParsedCommandLine

  /**
   * The options to read the project with. Nothing is emitted, and options the compiler doesn't know are replaced.
   */
  options: TS.CompilerOptions
}

/**
 * The errors for an option or value the compiler doesn't know, such as `"target": "es2026"`, which TypeScript 7 added
 */
const UNKNOWN_OPTION_CODES = [5023, 5025, 6046]

/**
 * Stands in for a `target` or `lib` the compiler doesn't know, which it leaves out, with the newest ones it has
 */
const newestLibrary = (
  ts: typeof TS,
  { target, lib }: TS.CompilerOptions
): TS.CompilerOptions => ({
  target: target ?? ts.ScriptTarget.ESNext,
  lib: lib && [...lib, 'lib.esnext.d.ts']
})

/**
 * Reads a project's tsconfig, without reading the files it includes
 * @param typeScript the compiler to read it with
 * @param configFile the absolute path of the tsconfig
 * @returns the project, or what stops it being read
 */
export const readProject = (
  { ts, isProjectVersion }: LoadedTypeScript,
  configFile: string
): Project | { problems: string[] } => {
  const formatDiagnostic = (diagnostic: TS.Diagnostic): string =>
    ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')

  const configProblems: string[] = []
  const parsed = ts.getParsedCommandLineOfConfigFile(configFile, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: diagnostic =>
      configProblems.push(formatDiagnostic(diagnostic))
  })
  if (!parsed || configProblems.length) {
    return {
      problems: configProblems.length
        ? configProblems
        : [`${configFile} could not be read`]
    }
  }
  // The project's compiler is newer than the one reading it, so it may have options this one doesn't
  const newerOptions = isProjectVersion
    ? []
    : parsed.errors.filter(({ code }) => UNKNOWN_OPTION_CODES.includes(code))
  const parseErrors = parsed.errors.filter(
    diagnostic =>
      diagnostic.category === ts.DiagnosticCategory.Error &&
      !newerOptions.includes(diagnostic)
  )
  if (parseErrors.length) {
    return { problems: parseErrors.map(formatDiagnostic) }
  }

  // Nothing is emitted, so output layout options only add noise, e.g. entry files outside rootDir
  return {
    parsed,
    options: {
      ...parsed.options,
      noEmit: true,
      rootDir: undefined,
      ...(newerOptions.length ? newestLibrary(ts, parsed.options) : {})
    }
  }
}
