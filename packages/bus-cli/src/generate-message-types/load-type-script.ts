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
}

/**
 * Loads TypeScript's compiler API. It's the project's own copy when that has the API, from 5.0 up to 6, so the project
 * is read with the version and defaults its build uses. TypeScript 7 has no such API, so a project with it, or without
 * TypeScript, is read with TypeScript 6, which this package depends on and has the same defaults.
 * @param cwd the directory to resolve the project's `typescript` from
 * @returns the TypeScript compiler API
 */
export const loadTypeScript = (cwd: string): LoadedTypeScript => {
  const ts = loadProjectTypeScript(cwd)
  return ts
    ? { ts, isProjectVersion: true }
    : {
        ts: createRequire(__filename)('typescript') as typeof TS,
        isProjectVersion: false
      }
}

const loadProjectTypeScript = (cwd: string): typeof TS | undefined => {
  let ts: Partial<typeof TS>
  try {
    ts = createRequire(join(cwd, 'package.json'))('typescript') as Partial<
      typeof TS
    >
  } catch {
    return undefined
  }
  const isSupported =
    typeof ts.createProgram === 'function' && parseInt(ts.version!, 10) >= 5
  return isSupported ? (ts as typeof TS) : undefined
}
