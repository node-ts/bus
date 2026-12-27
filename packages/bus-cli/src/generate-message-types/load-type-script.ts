import { createRequire } from 'node:module'
import { join } from 'node:path'
import type * as TS from 'typescript'

/**
 * The TypeScript compiler API, and whose copy it is
 */
export interface LoadedTypeScript {
  ts: typeof TS

  /**
   * Whether it's the project's own copy, so it knows every option in the project's tsconfig
   */
  isProjectVersion: boolean

  /**
   * The project's version, when it isn't used because it's 7 or later, which has no compiler API
   */
  replacedVersion?: string
}

/**
 * Loads TypeScript's compiler API. It's the project's own copy when that has the API, from 5.0 up to 6, so the project
 * is read with the version and defaults its build uses. TypeScript 7 has no such API, so a project with it, or without
 * TypeScript, is read with TypeScript 6, which this package depends on and has the same defaults.
 * @param cwd the directory to resolve the project's `typescript` from
 * @returns the TypeScript compiler API
 */
export const loadTypeScript = (cwd: string): LoadedTypeScript => {
  const project = loadProjectTypeScript(cwd)
  const version = project?.version
  const major = parseInt(version ?? '', 10)
  if (typeof project?.createProgram === 'function' && major >= 5) {
    return { ts: project as typeof TS, isProjectVersion: true }
  }
  return {
    ts: createRequire(__filename)('typescript') as typeof TS,
    isProjectVersion: false,
    replacedVersion: major >= 7 ? version : undefined
  }
}

const loadProjectTypeScript = (cwd: string): Partial<typeof TS> | undefined => {
  try {
    return createRequire(join(cwd, 'package.json'))('typescript') as Partial<
      typeof TS
    >
  } catch {
    return undefined
  }
}
